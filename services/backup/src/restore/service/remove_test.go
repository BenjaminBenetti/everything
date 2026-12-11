package service

import (
	"context"
	"os"
	"testing"

	"everything/backup/src/archive/codec"
)

type idleStore struct{}

func (idleStore) Recover(context.Context) error                 { return nil }
func (idleStore) Capture(context.Context, string, string) error { return nil }
func (idleStore) Prepare(context.Context, string, string, codec.Inventory) (Review, error) {
	return Review{}, nil
}
func (idleStore) Replace(context.Context, string, string, string) error { return nil }

// A cancelled upload whose staging can't be removed forgets its password at once and is fenced
// until a later removal succeeds.
func TestFailedRemovalForgetsPasswordAndFencesTheJob(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	jobs, err := Open(t.Context(), root, idleStore{})
	if err != nil {
		t.Fatal(err)
	}
	defer jobs.Close()
	password := []byte("Synthetic cleanup password — 12+")
	if err := jobs.Start("owner", Credential{Password: password}, "import", 2*PartBytes); err != nil {
		t.Fatal(err)
	}
	if err := jobs.Part("owner", 0, make([]byte, PartBytes)); err != nil {
		t.Fatal(err)
	}
	j := jobs.current
	if j.password == nil {
		t.Fatal("the job should hold its password until preparation")
	}
	held := j.password

	// Replace the staging directory with a file, which RemoveStage refuses to delete.
	if err := os.RemoveAll(j.dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(j.dir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := jobs.Cancel("owner"); err == nil {
		t.Fatal("removal should have failed")
	}
	if j.password != nil || j.key != "" {
		t.Fatal("a failed removal kept the job's credential")
	}
	for _, b := range held {
		if b != 0 {
			t.Fatal("the password's bytes were not cleared")
		}
	}
	status, err := jobs.Status("owner")
	if err != nil || status.Phase != "cleanup-required" {
		t.Fatalf("status %+v %v", status, err)
	}
	if err := jobs.Part("owner", PartBytes, make([]byte, PartBytes)); err != ErrState {
		t.Fatalf("an upload continued without its password: %v", err)
	}
	if err := jobs.Prepare("owner"); err != ErrState {
		t.Fatalf("preparation continued without its password: %v", err)
	}
	if err := jobs.Start("owner", Credential{Password: password}, "import", 1); err != ErrState {
		t.Fatalf("a second job started beside the fenced one: %v", err)
	}

	// Retried removal ends the job once staging can be removed.
	if err := os.Remove(j.dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(j.dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := jobs.Cancel("owner"); err != nil {
		t.Fatal(err)
	}
	if status, _ := jobs.Status("owner"); status.Phase != "idle" {
		t.Fatalf("status after retry: %s", status.Phase)
	}
}

// A restored job that still can't clean up keeps saying it was restored.
func TestFailedRemovalKeepsRestoredOutcome(t *testing.T) {
	root := t.TempDir()
	if err := os.Chmod(root, 0700); err != nil {
		t.Fatal(err)
	}
	jobs, err := Open(t.Context(), root, idleStore{})
	if err != nil {
		t.Fatal(err)
	}
	defer jobs.Close()
	dir := root + "/job-restored"
	if err := os.WriteFile(dir, nil, 0600); err != nil {
		t.Fatal(err)
	}
	jobs.current = &job{owner: "owner", dir: dir, status: Status{Phase: "restored-cleanup-required"}}
	if err := jobs.Cancel("owner"); err == nil {
		t.Fatal("removal should have failed")
	}
	if status, _ := jobs.Status("owner"); status.Phase != "restored-cleanup-required" {
		t.Fatalf("status %s", status.Phase)
	}
	os.Remove(dir)
}
