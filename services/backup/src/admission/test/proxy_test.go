package admission_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	admission "everything/backup/src/admission/adapter"
)

const decision = "00000000000000000000000000000001"

// A real in-flight append must finish before the pause is acknowledged. New writes stay
// blocked across gate recreation. A separate Fleet repository keeps its ordinary endpoint.
func TestDurableAdmission(t *testing.T) {
	dir := t.TempDir()
	data := filepath.Join(t.TempDir(), "writes")
	entered, release := make(chan struct{}), make(chan struct{})
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v2/artifacts/build/blobs/uploads/inflight" {
			close(entered)
			<-release
		}
		f, e := os.OpenFile(data, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
		if e != nil {
			t.Error(e)
			return
		}
		_, e = io.WriteString(f, r.URL.Path+"\n")
		if e != nil {
			t.Error(e)
		}
		f.Close()
		w.WriteHeader(204)
	}))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	open := func() *admission.Gate {
		g, e := admission.Open(dir, "images", "", u)
		if e != nil {
			t.Fatal(e)
		}
		return g
	}
	g := open()
	send := func(g *admission.Gate, path string) int {
		res := httptest.NewRecorder()
		g.ServeHTTP(res, httptest.NewRequest("PUT", path, nil))
		return res.Code
	}
	first := make(chan int, 1)
	go func() { first <- send(g, "/v2/artifacts/build/blobs/uploads/inflight") }()
	<-entered
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	paused := make(chan error, 1)
	go func() { paused <- g.Pause(ctx, decision) }()
	for {
		if _, e := os.Stat(filepath.Join(dir, "hold")); e == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-time.After(time.Millisecond):
		}
	}
	if code := send(g, "/v2/artifacts/build/manifests/late"); code != 503 {
		t.Fatalf("write during drain returned %d", code)
	}
	select {
	case <-paused:
		t.Fatal("acknowledged before write completed")
	default:
	}
	close(release)
	if <-first != 204 {
		t.Fatal("first writer failed")
	}
	if e := <-paused; e != nil {
		t.Fatal(e)
	}
	g = open()
	if send(g, "/v2/artifacts/build/manifests/late") != 503 || send(g, "/v2/fleet/worker/blobs/uploads/?from=artifacts%2Fbuild") != 503 {
		t.Fatal("lost registry hold")
	}
	if send(g, "/v2/fleet/worker/manifests/local") != 204 {
		t.Fatal("unrelated Fleet repo unavailable")
	}
	if e := g.Resume("11111111111111111111111111111111"); e == nil {
		t.Fatal("accepted unrelated decision")
	}
	if e := g.Resume(decision); e != nil {
		t.Fatal(e)
	}
	if send(g, "/v2/artifacts/build/manifests/after") != 204 {
		t.Fatal("write did not resume")
	}
	b, e := os.ReadFile(data)
	if e != nil || strings.Count(string(b), "\n") != 3 || strings.Contains(string(b), "late") {
		t.Fatalf("unexpected stored write count: %v", e)
	}
}

func TestRealmMaintenanceRoutes(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(204) }))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	g, e := admission.Open(t.TempDir(), "realm", "everything", u)
	if e != nil {
		t.Fatal(e)
	}
	if e = g.Pause(context.Background(), decision); e != nil {
		t.Fatal(e)
	}
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"POST", "/auth/realms/everything/everything-backup/snapshot", 204},
		{"POST", "/auth/realms/everything/everything-backup/replace", 204},
		{"GET", "/auth/realms/everything/everything-backup/snapshot", 503},
		{"POST", "/auth/realms/master/everything-backup/snapshot", 503},
		{"POST", "/auth/admin/realms/everything/users", 503},
	} {
		res := httptest.NewRecorder()
		g.ServeHTTP(res, httptest.NewRequest(tc.method, tc.path, nil))
		if res.Code != tc.status {
			t.Errorf("%s returned %d", tc.path, res.Code)
		}
	}
}
