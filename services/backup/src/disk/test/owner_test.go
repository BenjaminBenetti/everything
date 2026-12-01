package disk_test

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"everything/backup/src/archive/codec"
	disk "everything/backup/src/disk/adapter"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const app = "90000000-0000-4000-a000-000000000001"
const txn = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func ok(t *testing.T, e error) {
	t.Helper()
	if e != nil {
		t.Fatal(e)
	}
}

type binding struct {
	live, next, scratch, held string
	running                   bool
}

func local(t *testing.T, jobs string) (disk.Owner, *binding, func()) {
	b := &binding{live: t.TempDir(), scratch: t.TempDir(), running: true}
	token := strings.Repeat("f", 64)
	var handler http.Handler
	data := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handler == nil {
			w.WriteHeader(503)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	control := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var c struct{ ID, App, Mode string }
		if json.NewDecoder(r.Body).Decode(&c) != nil || r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(403)
			return
		}
		verb := filepath.Base(r.URL.Path)
		var out any = map[string]any{}
		if verb != "pause" && verb != "probe" && b.held != c.ID {
			w.WriteHeader(409)
			return
		}
		switch verb {
		case "pause":
			b.held = c.ID
			b.running = false
		case "resume":
			b.held = ""
			b.running = true
		case "list":
			out = map[string]any{"disks": []disk.Item{{App: app, Owner: "person", Gi: 1, Anchor: "local-anchor"}}}
		case "open":
			if c.App != app {
				w.WriteHeader(409)
				return
			}
			path := b.live
			if c.Mode == "populate" {
				b.next = t.TempDir()
				path = b.next
			}
			handler = disk.MountedDisk{Root: path, Scratch: b.scratch, Role: c.Mode, Token: token}.Handler()
			out = map[string]string{"token": token}
		case "close":
			handler = nil
		case "abort":
			b.next = ""
		case "commit":
			if b.next != "" {
				b.live, b.next = b.next, ""
			}
		default:
			w.WriteHeader(404)
			return
		}
		_ = json.NewEncoder(w).Encode(out)
	}))
	return disk.Owner{Jobs: jobs, Journal: t.TempDir(), Control: control.URL, Namespace: "fixture", Token: token, Client: control.Client(), ReaderURL: func(string, string) string { return data.URL }}, b, func() { control.Close(); data.Close() }
}

func TestMountedDiskArchive(t *testing.T) {
	ctx := t.Context()
	jobs := t.TempDir()
	p := filepath.Join(jobs, "job-1", "projection")
	for _, s := range []string{"everything", "workspaces", "artifacts", "content", "images", "app-databases", "credentials", "realm", "fleet-definitions", "telemetry"} {
		ok(t, os.MkdirAll(filepath.Join(p, s), 0700))
	}
	raw, _ := json.Marshal(map[string]any{"id": app, "owner_id": "person", "kind": "dynamic", "running": true, "disk_gi": 1, "live_deployment": 3})
	var row bytes.Buffer
	_ = binary.Write(&row, binary.BigEndian, uint32(len(raw)))
	row.Write(raw)
	ok(t, os.WriteFile(filepath.Join(p, "artifacts", "artifacts.rows"), row.Bytes(), 0600))
	source, src, close := local(t, jobs)
	ok(t, os.Mkdir(filepath.Join(src.live, "empty"), 0700))
	text := []byte("saved application disk bytes\n")
	ok(t, os.WriteFile(filepath.Join(src.live, "app-state"), text, 0750))
	ok(t, source.Pause(ctx, txn))
	_, err := source.Apply(ctx, "capture", txn, "job-1")
	ok(t, err)
	ok(t, source.Resume(ctx, txn, false))
	if !src.running {
		t.Fatal("source was not resumed")
	}
	var key [32]byte
	_, err = rand.Read(key[:])
	ok(t, err)
	secret := base64.RawURLEncoding.EncodeToString(key[:])
	var file bytes.Buffer
	_, err = codec.Export(ctx, p, &file, secret)
	ok(t, err)
	for _, site := range []string{"same", "different"} {
		j := "job-2"
		dJobs := t.TempDir()
		dest, b, stop := source, src, close
		if site == "different" {
			dest, b, stop = local(t, dJobs)
		}
		dest.Jobs = dJobs
		dir := filepath.Join(dJobs, j)
		ok(t, os.Mkdir(dir, 0700))
		_, err = codec.Extract(ctx, bytes.NewReader(file.Bytes()), filepath.Join(dir, "projection"), secret)
		ok(t, err)
		earlier := b.live
		ok(t, os.WriteFile(filepath.Join(earlier, "app-state"), []byte("pre-import"), 0600))
		ok(t, dest.Pause(ctx, txn))
		first, err := dest.Apply(ctx, "inspect", txn, j)
		ok(t, err)
		if first == nil {
			t.Fatal("missing preview")
		}
		for _, v := range []string{"validate", "stage", "abort", "stage", "commit", "commit"} {
			_, err = dest.Apply(ctx, v, txn, j)
			ok(t, err)
		}
		ok(t, dest.Resume(ctx, txn, true))
		stop()
		got, e := os.ReadFile(filepath.Join(b.live, "app-state"))
		ok(t, e)
		if !bytes.Equal(got, text) {
			t.Fatal("invalid replacement")
		}
		prior, e := os.ReadFile(filepath.Join(earlier, "app-state"))
		ok(t, e)
		if string(prior) != "pre-import" {
			t.Fatal("previous PVC was mutated")
		}
		info, e := os.Stat(filepath.Join(b.live, "app-state"))
		ok(t, e)
		if info.Mode().Perm() != 0750 {
			t.Fatal("lost file mode")
		}
		info, e = os.Stat(filepath.Join(b.live, "empty"))
		ok(t, e)
		if !info.IsDir() {
			t.Fatal("lost empty directory")
		}
	}
	t.Logf("same and independent disk stores restored archive %s (%d bytes)", fmt.Sprintf("%x", sha256.Sum256(file.Bytes())), file.Len())
}
