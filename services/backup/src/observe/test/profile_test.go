package observe_test

import (
	"os"
	"path/filepath"
	"testing"

	observe "everything/backup/src/observe/adapter"
)

func TestExplicitlyDisabledProfile(t *testing.T) {
	root := t.TempDir()
	job := "job-2"
	id := "00112233445566778899aabbccddeeff"
	path := filepath.Join(root, job, "projection")
	if e := os.MkdirAll(path, 0700); e != nil {
		t.Fatal(e)
	}
	off := observe.Owner{Jobs: root}
	for _, verb := range []string{"capture", "validate", "stage"} {
		if _, e := off.Apply(t.Context(), verb, id, job); e != nil {
			t.Fatal(e)
		}
	}
	on := observe.Owner{Jobs: root, Enabled: true}
	if _, e := on.Apply(t.Context(), "validate", id, job); e == nil {
		t.Fatal("enabled owner accepted a disabled snapshot")
	}
	if e := os.WriteFile(filepath.Join(path, "telemetry", "retained.oo1"), []byte("native"), 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := off.Apply(t.Context(), "validate", id, job); e == nil {
		t.Fatal("disabled owner accepted retained data")
	}
}
