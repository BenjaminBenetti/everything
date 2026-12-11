package restore_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"everything/backup/src/restore/service"
	"everything/backup/src/settings/controller"
)

type installation struct {
	dir, program, session string
	jobs                  *service.Jobs
	api                   http.Handler
}

func newInstance(t *testing.T, site string) *installation {
	t.Helper()
	return newInstanceWith(t, site, func(s service.Storage) service.Storage { return s })
}

// newInstanceWith lets a test observe the storage owner's calls.
func newInstanceWith(t *testing.T, site string, wrap func(service.Storage) service.Storage) *installation {
	t.Helper()
	root := t.TempDir()
	dir := filepath.Join(root, site)
	stage := filepath.Join(root, "staging")
	if err := os.Mkdir(stage, 0700); err != nil {
		t.Fatal(err)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		t.Fatal(err)
	}
	script, err := filepath.Abs("../../../../../testing/backup/src/installation/fixture/installation.mjs")
	if err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(root, "fixture-driver")
	quote := func(s string) string { return "'" + strings.ReplaceAll(s, "'", "'\"'\"'") + "'" }
	cmd := "#!/bin/sh\nexec " + quote(node) + " --no-warnings " + quote(script) + " " + quote(dir) + " \"$@\"\n"
	if err = os.WriteFile(program, []byte(cmd), 0700); err != nil {
		t.Fatal(err)
	}
	s := &installation{dir: dir, program: program, session: strings.Repeat("a", 64)}
	s.fixture(t, "seed", map[string]any{"site": site, "large": site == "source"})
	s.jobs, err = service.Open(t.Context(), stage, wrap(fixtureOperator{Program: program}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.jobs.Close() })
	s.api = controller.Handler(s.jobs)
	return s
}

func (s *installation) fixture(t *testing.T, verb string, body any) {
	t.Helper()
	data, _ := json.Marshal(body)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, s.program, verb)
	cmd.Stdin = bytes.NewReader(data)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("synthetic %s failed: %v (%d diagnostic bytes)", verb, err, len(out))
	}
}

func (s *installation) call(t *testing.T, verb, session, offset string, body io.Reader) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest("POST", "/"+verb, body)
	r.Header.Set("X-Backup-Session", session)
	if offset != "" {
		r.Header.Set("X-Backup-Offset", offset)
	}
	w := httptest.NewRecorder()
	s.api.ServeHTTP(w, r)
	return w
}
func (s *installation) send(t *testing.T, verb string, body any, want int) {
	t.Helper()
	raw, _ := json.Marshal(body)
	if w := s.call(t, verb, s.session, "", bytes.NewReader(raw)); w.Code != want {
		t.Fatalf("%s returned %d; wanted %d", verb, w.Code, want)
	}
}
func (s *installation) wait(t *testing.T, want string) service.Status {
	t.Helper()
	end := time.Now().Add(2 * time.Minute)
	for time.Now().Before(end) {
		res := s.call(t, "status", s.session, "", nil)
		var status service.Status
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &status) != nil {
			t.Fatal("invalid fixture status")
		}
		if status.Phase == want {
			return status
		}
		if status.Phase == "failed" || status.Phase == "recovery-required" {
			t.Fatalf("fixture failed while waiting for %s", want)
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("fixture timeout waiting for %s", want)
	return service.Status{}
}

func (s *installation) upload(t *testing.T, file, key string) {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	s.send(t, "import", map[string]any{"size": st.Size(), "recoveryKey": key}, 204)
	part := make([]byte, service.PartBytes)
	var offset int64
	for {
		n, err := io.ReadFull(f, part)
		if n > 0 {
			w := s.call(t, "part", s.session, strconv.FormatInt(offset, 10), bytes.NewReader(part[:n]))
			if w.Code != 204 {
				t.Fatal("part upload failed")
			}
			if offset == 0 && s.call(t, "part", s.session, "0", bytes.NewReader(part[:n])).Code != 409 {
				t.Fatal("accepted duplicate part")
			}
			offset += int64(n)
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	s.send(t, "prepare", nil, 204)
}

// This writer supplies a real output file to the same streaming HTTP handler used by the helper.
type fileResponse struct {
	file    *os.File
	headers http.Header
	code    int
}

func (w *fileResponse) Header() http.Header         { return w.headers }
func (w *fileResponse) Write(b []byte) (int, error) { return w.file.Write(b) }
func (w *fileResponse) WriteHeader(code int)        { w.code = code }

func TestSameAndIndependentInstallation(t *testing.T) {
	source := newInstance(t, "source")
	destination := newInstance(t, "destination")
	rawKey := make([]byte, 32)
	rand.Read(rawKey)
	key := base64.RawURLEncoding.EncodeToString(rawKey)
	if s := source.call(t, "status", "invalid", "", nil).Code; s != 403 {
		t.Fatal("unbound access")
	}
	source.send(t, "export", map[string]string{"recoveryKey": key}, 204)
	status := source.wait(t, "download")
	if status.Inventory.Stores["workspaces"].Bytes <= 25<<20 {
		t.Fatal("large workspace missing")
	}
	if source.call(t, "download", strings.Repeat("b", 64), "", nil).Code != 403 {
		t.Fatal("another session downloaded the file")
	}
	file := filepath.Join(t.TempDir(), "saved.evb")
	f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/download", nil)
	r.Header.Set("X-Backup-Session", source.session)
	w := &fileResponse{file: f, headers: http.Header{}, code: 200}
	source.api.ServeHTTP(w, r)
	if err = f.Close(); err != nil || w.code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("download failed")
	}
	f, err = os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	digest := sha256.New()
	wire, err := io.Copy(digest, f)
	f.Close()
	if err != nil || wire <= 25<<20 {
		t.Fatal("fixture did not exercise a large portable file")
	}
	t.Logf("single encrypted file bytes=%d sha256=%s", wire, hex.EncodeToString(digest.Sum(nil))[:16])
	source.send(t, "cancel", nil, 204)
	source.fixture(t, "change", nil)
	for _, target := range []*installation{source, destination} {
		name := filepath.Base(target.dir)
		before, err := os.ReadFile(filepath.Join(target.dir, "active"))
		if err != nil {
			t.Fatal(err)
		}
		target.upload(t, file, key)
		preview := target.wait(t, "review")
		if preview.Review.Existing["everything"].Files == 0 || preview.Review.RequiredBytes > preview.Review.AvailableBytes || len(preview.Review.Reconnect) != 1 {
			t.Fatal("incomplete replacement preview")
		}
		if preview.Inventory.SHA256 != status.Inventory.SHA256 {
			t.Fatal("contents changed")
		}
		target.send(t, "replace", map[string]string{"phrase": "REPLACE"}, 409)
		other := strings.Repeat("b", 64)
		if target.call(t, "status", other, "", nil).Code != 403 || target.call(t, "cancel", other, "", nil).Code != 403 || target.call(t, "replace", other, "", strings.NewReader(`{"phrase":"REPLACE","confirmation":"`+preview.Confirmation+`"}`)).Code != 403 {
			t.Fatal("another session could affect restore")
		}
		if after, _ := os.ReadFile(filepath.Join(target.dir, "active")); !bytes.Equal(before, after) {
			t.Fatal("preview modified target")
		}
		target.send(t, "replace", map[string]string{"phrase": "REPLACE", "confirmation": preview.Confirmation}, 204)
		target.wait(t, "restored")
		target.fixture(t, "check", map[string]string{"site": name})
		target.send(t, "cancel", nil, 204)
		if target == source {
			if err = os.Rename(source.dir, source.dir+".offline"); err != nil {
				t.Fatal(err)
			}
		}
		t.Log("verified restored snapshot on " + name)
	}
}

func TestInterruptedReplacementKeepsPreviousGeneration(t *testing.T) {
	instance := newInstance(t, "destination")
	// The driver exits after selecting the candidate; its durable journal must restore the prior state.
	key := make([]byte, 32)
	rand.Read(key)
	k := base64.RawURLEncoding.EncodeToString(key)
	instance.send(t, "export", map[string]string{"recoveryKey": k}, 204)
	instance.wait(t, "download")
	res := instance.call(t, "download", instance.session, "", nil)
	if res.Code != 200 {
		t.Fatal("download")
	}
	f := filepath.Join(t.TempDir(), "snapshot")
	if err := os.WriteFile(f, res.Body.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	instance.send(t, "cancel", nil, 204)
	instance.upload(t, f, k)
	preview := instance.wait(t, "review")
	prior, _ := os.ReadFile(filepath.Join(instance.dir, "active"))
	os.WriteFile(filepath.Join(instance.dir, "interrupt"), []byte("fixture"), 0600)
	instance.send(t, "replace", map[string]string{"confirmation": preview.Confirmation, "phrase": "REPLACE"}, 204)
	instance.wait(t, "failed")
	now, _ := os.ReadFile(filepath.Join(instance.dir, "active"))
	if !bytes.Equal(prior, now) {
		t.Fatal("interrupted restore changed active data")
	}
	instance.send(t, "cancel", nil, 204)
}
