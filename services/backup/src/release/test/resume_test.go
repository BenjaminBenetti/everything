package release_test

import (
	"encoding/json"
	release "everything/backup/src/release/adapter"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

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
