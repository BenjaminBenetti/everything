package release_test

import (
	"encoding/json"
	release "everything/backup/src/release/adapter"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

// A rollout can inherit a full commit or a partial rollback written by any released
// coordinator. Only a genuine vote prefix can authorize even the final writer resume.
func TestFleetLastAndPreviousVoteOrders(t *testing.T) {
	root, err := os.MkdirTemp("", "evb-order-")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(root)
	socket := filepath.Join(root, "runtime.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	var resumes atomic.Int32
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/resume" {
			w.WriteHeader(409)
			return
		}
		resumes.Add(1)
		w.WriteHeader(200)
	})}
	go server.Serve(listener)
	defer server.Close()
	driver := release.Driver{Journal: root, RuntimeSocket: socket}
	check := func(participants []string, commit, valid bool) {
		t.Helper()
		b, err := json.Marshal(map[string]any{
			"id": "00112233445566778899aabbccddeeff", "participants": participants,
			"commit": commit, "resolved": true,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "decision"), b, 0600); err != nil {
			t.Fatal(err)
		}
		before := resumes.Load()
		err = driver.Recover(t.Context())
		if (err == nil) != valid || (resumes.Load() == before+1) != valid {
			t.Fatalf("participants %v commit %v: got %v, expected valid %v", participants, commit, err, valid)
		}
	}
	for _, order := range []string{
		"everything app-databases artifacts workspaces content images app-disks credentials realm fleet-definitions telemetry",
		"everything app-databases credentials artifacts workspaces content images app-disks realm fleet-definitions telemetry",
		"everything app-databases credentials app-disks artifacts workspaces content images realm fleet-definitions telemetry",
		"everything app-databases artifacts workspaces content images app-disks credentials realm telemetry fleet-definitions",
		"everything app-databases credentials app-disks artifacts workspaces content images realm telemetry fleet-definitions",
	} {
		names := strings.Fields(order)
		check(names, true, true)
		check(names[:10], false, true)
		check(names[:10], true, false)
		check(append(names[:10], names[9]), true, false)
	}
	check([]string{"everything", "fleet-definitions"}, false, false)
	check([]string{"unknown"}, false, false)
}

// Simulate an interruption after all storage owners resolved but before the final writer
// acknowledged resume. Replaying a data owner now could overwrite a new ordinary write.
func TestResumeRetryDoesNotReplayResolvedStore(t *testing.T) {
	root, e := os.MkdirTemp("", "evb-fence-")
	if e != nil {
		t.Fatal(e)
	}
	defer os.RemoveAll(root)
	ownerCalls, resumeCalls := atomic.Int32{}, atomic.Int32{}
	for _, name := range []string{"everything", "runtime"} {
		dir := filepath.Join(root, name, "private")
		if e = os.MkdirAll(dir, 0700); e != nil {
			t.Fatal(e)
		}
		l, e := net.Listen("unix", filepath.Join(dir, "owner.sock"))
		if e != nil {
			t.Fatal(e)
		}
		s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/abort" {
				ownerCalls.Add(1)
			} else if r.URL.Path == "/resume" && resumeCalls.Add(1) == 1 {
				w.WriteHeader(409)
				return
			}
			w.WriteHeader(200)
		})}
		go s.Serve(l)
		defer s.Close()
	}
	b, _ := json.Marshal(map[string]any{"id": "00112233445566778899aabbccddeeff", "participants": []string{"everything"}})
	if e = os.WriteFile(filepath.Join(root, "decision"), b, 0600); e != nil {
		t.Fatal(e)
	}
	d := release.Driver{Sockets: root, Journal: root}
	if d.Recover(t.Context()) == nil {
		t.Fatal("expected interrupted resume")
	}
	if e = d.Recover(t.Context()); e != nil {
		t.Fatal(e)
	}
	if ownerCalls.Load() != 1 || resumeCalls.Load() != 2 {
		t.Fatal("retried a resolved store or failed to resume")
	}
}
