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
		{"POST", "/auth/realms/everything/everything-backup/scoped", 204},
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

// While the realm is held, the backup owner lists its scoped app clients through the gate, as its
// inspection and capture need, and the resource still authenticates the caller itself. Nothing else
// near that path passes: not another method, verb, realm, spelling, or the capabilities resource.
func TestRealmScopedInventoryWhileHeld(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var reached []string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reached = append(reached, r.Method+" "+r.URL.Path)
		if r.Header.Get("Authorization") != "Bearer "+token {
			w.WriteHeader(401)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"clients":[]}`)
	}))
	defer backend.Close()
	u, _ := url.Parse(backend.URL)
	g, e := admission.Open(t.TempDir(), "realm", "everything", u)
	if e != nil {
		t.Fatal(e)
	}
	if e = g.Pause(context.Background(), decision); e != nil {
		t.Fatal(e)
	}
	const scoped = "/auth/realms/everything/everything-backup/scoped"
	send := func(method, target, authorization string) *httptest.ResponseRecorder {
		res := httptest.NewRecorder()
		q := httptest.NewRequest(method, target, strings.NewReader(""))
		if authorization != "" {
			q.Header.Set("Authorization", authorization)
		}
		g.ServeHTTP(res, q)
		return res
	}
	if res := send("POST", scoped, "Bearer "+token); res.Code != 200 || res.Body.String() != `{"clients":[]}` {
		t.Fatalf("held scoped inventory returned %d %q", res.Code, res.Body.String())
	}
	for _, authorization := range []string{"", "Bearer wrong"} {
		if res := send("POST", scoped, authorization); res.Code != 401 {
			t.Fatalf("the provider's own authentication was bypassed: %d", res.Code)
		}
	}
	forwarded := len(reached)
	for _, tc := range []struct{ method, target string }{
		{"GET", scoped},
		{"PUT", scoped},
		{"POST", scoped + "/"},
		{"POST", scoped + "/x"},
		{"POST", scoped + "x"},
		{"POST", "/auth/realms/everything/everything-backup/Scoped"},
		{"POST", "/auth/realms/everything/everything-backup/sc%6fped"},
		{"POST", "/auth/realms/everything/everything-backup/x/../scoped"},
		{"POST", "/auth/realms/master/everything-backup/scoped"},
		{"POST", "/auth/realms/everything/everything-backup/capabilities"},
		{"GET", "/auth/realms/everything/everything-backup/capabilities"},
		{"POST", "/auth/realms/everything/protocol/openid-connect/token"},
		{"GET", "/auth/admin/realms/everything/clients"},
		{"POST", "/auth/admin/realms/everything/clients"},
	} {
		if res := send(tc.method, tc.target, "Bearer "+token); res.Code != 503 {
			t.Errorf("%s %s returned %d while held", tc.method, tc.target, res.Code)
		}
	}
	if len(reached) != forwarded {
		t.Fatalf("held requests reached the realm: %v", reached[forwarded:])
	}
	if e = g.Resume(decision); e != nil {
		t.Fatal(e)
	}
	if res := send("POST", "/auth/realms/everything/protocol/openid-connect/token", ""); res.Code != 401 {
		t.Fatalf("ordinary traffic did not resume: %d", res.Code)
	}
}
