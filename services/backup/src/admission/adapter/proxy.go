// Package adapter fences ordinary access to native release services while retaining their typed
// maintenance endpoint. Application URLs, tokens and payloads never enter the durable journal.
package adapter

import (
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

var idPattern = regexp.MustCompile("^[0-9a-f]{32}$")
var realmName = regexp.MustCompile("^[a-zA-Z0-9_-]{1,80}$")
var errHeld = errors.New("native storage admission is held")

type Gate struct {
	mu               sync.Mutex
	change           sync.Mutex
	held             string
	active           int
	drained          chan struct{}
	dir, kind, realm string
	proxy            *httputil.ReverseProxy
}

// Open reads the durable decision before starting any listener. The composition root fixes the
// upstream on the pod loopback interface and selects the only two supported service profiles.
func Open(dir, kind, realm string, upstream *url.URL) (*Gate, error) {
	if !filepath.IsAbs(dir) || (kind != "realm" && kind != "images") || (kind == "realm" && (!realmName.MatchString(realm) || realm == "master")) || upstream.Scheme != "http" || upstream.Hostname() != "127.0.0.1" {
		return nil, errHeld
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	g := &Gate{dir: dir, kind: kind, realm: realm}
	b, e := os.ReadFile(filepath.Join(dir, "hold"))
	if e == nil {
		g.held = string(b)
		if !idPattern.MatchString(g.held) {
			return nil, errHeld
		}
	} else if !errors.Is(e, os.ErrNotExist) {
		return nil, e
	}
	g.proxy = &httputil.ReverseProxy{Rewrite: func(p *httputil.ProxyRequest) {
		p.SetURL(upstream)
		p.Out.Host = p.In.Host
		for _, h := range []string{"X-Forwarded-For", "X-Forwarded-Host", "X-Forwarded-Proto", "X-Forwarded-Port"} {
			if v := p.In.Header.Values(h); len(v) > 0 {
				p.Out.Header[h] = v
			}
		}
	}, ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { w.WriteHeader(http.StatusServiceUnavailable) }}
	return g, nil
}
func (g *Gate) independent(r *http.Request) bool {
	p := r.URL.Path
	if r.URL.RawPath != "" || strings.ContainsAny(p, "\\%") || path.Clean(p) != strings.TrimSuffix(p, "/") {
		return false
	}
	if g.kind == "realm" {
		prefix := "/auth/realms/" + g.realm + "/everything-backup/"
		if !strings.HasPrefix(p, prefix) || r.Method != "POST" {
			return false
		}
		// The realm backup resource's fixed operations, which it authenticates itself; scoped lists the
		// realm's scoped app clients for the backup owner's plan.
		v := strings.TrimPrefix(p, prefix)
		return v == "snapshot" || v == "scoped" || v == "check" || v == "replace"
	}
	if p == "/v2/" || p == "/" {
		return true
	}
	if !strings.HasPrefix(p, "/v2/") || strings.HasPrefix(p, "/v2/artifacts/") || strings.HasPrefix(p, "/v2/_") {
		return false
	}
	values, e := url.ParseQuery(r.URL.RawQuery)
	if e != nil {
		return false
	}
	for _, from := range values["from"] {
		if from == "artifacts" || strings.HasPrefix(from, "artifacts/") {
			return false
		}
	}
	return true // A separate native repository, including the local Fleet worker registry.
}
func (g *Gate) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if g.independent(r) {
		g.proxy.ServeHTTP(w, r)
		return
	}
	g.mu.Lock()
	if g.held != "" {
		g.mu.Unlock()
		w.Header().Set("Retry-After", "3")
		w.WriteHeader(503)
		return
	}
	g.active++
	g.mu.Unlock()
	defer func() {
		g.mu.Lock()
		defer g.mu.Unlock()
		g.active--
		if g.active == 0 && g.drained != nil {
			close(g.drained)
			g.drained = nil
		}
	}()
	g.proxy.ServeHTTP(w, r)
}
func syncDir(dir string) error {
	f, e := os.Open(dir)
	if e != nil {
		return e
	}
	return errors.Join(f.Sync(), f.Close())
}
func (g *Gate) Pause(ctx context.Context, id string) error {
	if !idPattern.MatchString(id) {
		return errHeld
	}
	g.change.Lock()
	defer g.change.Unlock()
	g.mu.Lock()
	if g.held != "" && g.held != id {
		g.mu.Unlock()
		return errHeld
	}
	if g.held == "" {
		name := filepath.Join(g.dir, "hold")
		f, e := os.OpenFile(name+".new", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
		if e != nil {
			g.mu.Unlock()
			return e
		}
		_, e = f.WriteString(id)
		e = errors.Join(e, f.Sync(), f.Close())
		if e == nil {
			e = os.Rename(name+".new", name)
		}
		if e != nil {
			g.mu.Unlock()
			return e
		}
		g.held = id
	}
	if e := syncDir(g.dir); e != nil {
		g.mu.Unlock()
		return e
	}
	if g.active == 0 {
		g.mu.Unlock()
		return nil
	}
	if g.drained == nil {
		g.drained = make(chan struct{})
	}
	done := g.drained
	g.mu.Unlock()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (g *Gate) Resume(id string) error {
	g.change.Lock()
	defer g.change.Unlock()
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.held == "" {
		return nil
	}
	if g.held != id {
		return errHeld
	}
	e := os.Remove(filepath.Join(g.dir, "hold"))
	if e != nil && !errors.Is(e, os.ErrNotExist) {
		return e
	}
	if e = syncDir(g.dir); e != nil {
		return e
	}
	g.held = ""
	return nil
}
func (g *Gate) Control(token string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(token) != 64 || subtle.ConstantTimeCompare([]byte("Bearer "+token), []byte(r.Header.Get("Authorization"))) != 1 {
			w.WriteHeader(403)
			return
		}
		if r.Method != "POST" {
			w.WriteHeader(405)
			return
		}
		id := r.Header.Get("X-Decision")
		var e error
		switch r.URL.Path {
		case "/probe":
		case "/pause":
			e = g.Pause(r.Context(), id)
		case "/resume":
			e = g.Resume(id)
		default:
			w.WriteHeader(404)
			return
		}
		if e != nil {
			w.WriteHeader(409)
			return
		}
		w.WriteHeader(204)
	})
}

type Peer struct {
	URL, Token string
	Client     *http.Client
}

func (p Peer) Call(ctx context.Context, verb, id string) error {
	q, e := http.NewRequestWithContext(ctx, "POST", p.URL+"/"+verb, nil)
	if e != nil {
		return e
	}
	q.Header.Set("Authorization", "Bearer "+p.Token)
	q.Header.Set("X-Decision", id)
	r, e := p.Client.Do(q)
	if e != nil {
		return e
	}
	defer r.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(r.Body, 512))
	if r.StatusCode != 204 {
		return errHeld
	}
	return nil
}
