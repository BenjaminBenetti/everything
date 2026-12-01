package workspace_test

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"

	workspace "everything/backup/src/workspace/adapter"
)

// A restart after one old directory has moved must finish the durable decision and preserve
// the destination's local relays. An aborted vote must leave every original byte in place.
func TestWorkspaceOwnerRecoversPartialRename(t *testing.T) {
	root := t.TempDir()
	o := workspace.Owner{Volume: filepath.Join(root, "volume"), Jobs: filepath.Join(root, "jobs"), Journal: filepath.Join(root, "journal")}
	in := workspace.Operation{Job: "job-12", ID: "00112233445566778899aabbccddeeff"}
	const teammate = "00112233-4455-4677-8899-aabbccddeeff"
	p := filepath.Join(o.Jobs, in.Job, "projection")
	for _, d := range []string{o.Journal, filepath.Join(o.Volume, "shared"), filepath.Join(o.Volume, teammate), filepath.Join(o.Volume, ".fleet-client"), filepath.Join(p, "everything"), filepath.Join(p, "workspaces", "shared"), filepath.Join(p, "workspaces", teammate)} {
		if err := os.MkdirAll(d, 0700); err != nil {
			t.Fatal(err)
		}
	}
	put := func(dir, name, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	read := func(dir, name string) string {
		t.Helper()
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	put(o.Volume, teammate+"/notes", "old")
	put(o.Volume, ".fleet-client/local", "keep")
	put(filepath.Join(p, "workspaces"), teammate+"/notes", "restored")
	row := []byte(`{"id":"` + teammate + `"}`)
	if err := os.WriteFile(filepath.Join(p, "everything", "agents.rows"), append(binary.BigEndian.AppendUint32(nil, uint32(len(row))), row...), 0600); err != nil {
		t.Fatal(err)
	}
	// A valid catalog record cannot point to a missing or truncated published file.
	attachment := "10000000-0000-0000-0000-000000000000"
	row = []byte(`{"id":"` + attachment + `","agent_id":"` + teammate + `","status":"ready","size":4,"path":"/workspace/` + teammate + `/attachments/` + attachment + `/file"}`)
	put(filepath.Join(p, "everything"), "attachments.rows", string(append(binary.BigEndian.AppendUint32(nil, uint32(len(row))), row...)))
	if _, err := o.Apply(t.Context(), "validate", in); err == nil {
		t.Fatal("accepted a missing saved attachment")
	}
	put(filepath.Join(p, "everything"), "attachments.rows", "")
	apply := func(verb string) {
		t.Helper()
		if _, err := o.Apply(t.Context(), verb, in); err != nil {
			t.Fatal(verb, err)
		}
	}
	apply("stage")
	apply("abort")
	if read(o.Volume, teammate+"/notes") != "old" {
		t.Fatal("abort changed existing workspace")
	}
	apply("stage")
	if err := os.Rename(filepath.Join(o.Volume, teammate), filepath.Join(o.Volume, ".everything-restore-"+in.ID, "old", teammate)); err != nil {
		t.Fatal(err)
	}
	restarted := workspace.Owner{Volume: o.Volume, Jobs: o.Jobs, Journal: o.Journal}
	for range 2 {
		if _, err := restarted.Apply(t.Context(), "commit", in); err != nil {
			t.Fatal(err)
		}
	}
	if read(o.Volume, teammate+"/notes") != "restored" || read(o.Volume, ".fleet-client/local") != "keep" {
		t.Fatal("wrong recovered workspace or relay")
	}
}
