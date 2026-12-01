package content_test

import (
	"crypto/sha256"
	content "everything/backup/src/content/adapter"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func TestRevisionBytes(t *testing.T) {
	r := t.TempDir()
	data := []byte("synthetic old revision")
	hash := fmt.Sprintf("%x", sha256.Sum256(data))
	p := filepath.Join(r, "content", hash[:2])
	if err := os.MkdirAll(p, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p, hash), data, 0600); err != nil {
		t.Fatal(err)
	}
	ref := []content.Reference{{SHA256: hash, Size: int64(len(data))}}
	out := filepath.Join(t.TempDir(), "content")
	if err := content.Copy(t.Context(), r, out, ref); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(out, "content", hash[:2], hash))
	if err != nil || string(got) != string(data) {
		t.Fatal("revision bytes differ")
	}
	os.WriteFile(filepath.Join(p, hash), []byte("synthetic bad revision"), 0600)
	if err = content.Copy(t.Context(), r, filepath.Join(t.TempDir(), "content"), ref); err == nil {
		t.Fatal("bad content accepted")
	}
}
