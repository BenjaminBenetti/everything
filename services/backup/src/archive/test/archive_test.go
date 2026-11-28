package archive_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"everything/backup/src/archive/codec"
)

var domains = []string{"everything", "workspaces", "artifacts", "content", "images", "app-disks", "app-databases", "credentials", "realm", "fleet-definitions", "telemetry"}

func key() string { var k [32]byte; rand.Read(k[:]); return base64.RawURLEncoding.EncodeToString(k[:]) }
func projection(t *testing.T) string {
	t.Helper()
	p := t.TempDir()
	for _, s := range domains {
		if err := os.Mkdir(filepath.Join(p, s), 0700); err != nil {
			t.Fatal(err)
		}
	}
	return p
}

func TestArchiveIntegrityAndLimits(t *testing.T) {
	p := projection(t)
	k := key()
	if err := os.Mkdir(filepath.Join(p, "workspaces", "shared"), 0750); err != nil {
		t.Fatal(err)
	}
	content := bytes.Repeat([]byte("private fixture attachment\n"), 2048)
	if err := os.WriteFile(filepath.Join(p, "workspaces", "shared", "note"), content, 0750); err != nil {
		t.Fatal(err)
	}
	var archive bytes.Buffer
	inv, err := codec.Export(t.Context(), p, &archive, k)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(archive.Bytes(), []byte("fixture attachment")) {
		t.Fatal("plaintext in output")
	}
	stage := filepath.Join(t.TempDir(), "new")
	got, err := codec.Extract(t.Context(), bytes.NewReader(archive.Bytes()), stage, k)
	if err != nil || !reflect.DeepEqual(got, inv) {
		t.Fatalf("round trip: %v", err)
	}
	for _, name := range []string{"workspaces/shared", "workspaces/shared/note"} {
		info, err := os.Stat(filepath.Join(stage, name))
		if err != nil || info.Mode().Perm() != 0750 {
			t.Fatal("mode missing")
		}
	}
	actual, err := os.ReadFile(filepath.Join(stage, "workspaces/shared/note"))
	if err != nil || sha256.Sum256(actual) != sha256.Sum256(content) {
		t.Fatal("file differs")
	}
	for _, failure := range []string{"wrong key", "corrupt", "unsupported version", "truncated", "trailing", "cancelled"} {
		t.Run(failure, func(t *testing.T) {
			raw := bytes.Clone(archive.Bytes())
			pass := k
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			switch failure {
			case "wrong key":
				pass = key()
			case "corrupt":
				raw[len(raw)/2] ^= 1
			case "unsupported version":
				raw[7]++
			case "truncated":
				raw = raw[:len(raw)-1]
			case "trailing":
				raw = append(raw, 0)
			case "cancelled":
				cancel()
			}
			stage := filepath.Join(t.TempDir(), "pending")
			if _, err := codec.Extract(ctx, bytes.NewReader(raw), stage, pass); err == nil {
				t.Fatal("accepted invalid input")
			}
			if _, err := os.Lstat(stage); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("staging survived")
			}
		})
	}
}

func TestUnclassifiedStorageRequiresReview(t *testing.T) {
	for _, kind := range []string{"missing", "extra", "link"} {
		t.Run(kind, func(t *testing.T) {
			p := projection(t)
			switch kind {
			case "missing":
				os.Remove(filepath.Join(p, "realm"))
			case "extra":
				os.Mkdir(filepath.Join(p, "external"), 0700)
			case "link":
				os.Symlink("unavailable", filepath.Join(p, "workspaces", "external"))
			}
			if _, err := codec.Export(t.Context(), p, io.Discard, key()); err == nil {
				t.Fatal("accepted incomplete inventory")
			}
		})
	}
}
