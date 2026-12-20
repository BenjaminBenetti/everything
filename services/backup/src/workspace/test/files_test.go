package workspace_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	workspace "everything/backup/src/workspace/adapter"
)

func TestFrozenWorkspacePVC(t *testing.T) {
	const id = "fddd7d39-a57c-4962-b9f2-70ad5780919b"
	source := t.TempDir()
	for _, name := range []string{id + "/.pi/forks/main", id + "/.pi/channels", id + "/attachments/id", "shared", ".fleet-client", ".ssh-agent"} {
		if err := os.MkdirAll(filepath.Join(source, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{id + "/.pi/forks/main/f", id + "/.pi/channels/thread.jsonl", id + "/attachments/id/note", "shared/.project", ".fleet-client/fixture"} {
		if err := os.WriteFile(filepath.Join(source, name), []byte("synthetic"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	stage := filepath.Join(t.TempDir(), "workspaces")
	if err := workspace.Copy(t.Context(), source, stage, []string{id}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(stage, ".fleet-client")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("machine state included")
	}
	if _, err := os.Stat(filepath.Join(stage, id, ".pi/forks/main/f")); err != nil {
		t.Fatal("fork missing")
	}
	if data, err := os.ReadFile(filepath.Join(stage, id, ".pi/channels/thread.jsonl")); err != nil || string(data) != "synthetic" {
		t.Fatal("private channel session missing")
	}
	if err := os.Mkdir(filepath.Join(source, id, ".kube"), 0700); err != nil {
		t.Fatal(err)
	}
	incomplete := filepath.Join(t.TempDir(), "incomplete")
	if err := workspace.Copy(t.Context(), source, incomplete, []string{id}); err == nil {
		t.Fatal("unclassified machine config accepted")
	}
	if _, err := os.Stat(incomplete); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial workspace survived")
	}
}
