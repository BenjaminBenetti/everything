// Command observe supervises only the release-pinned OpenObserve executable. Its private
// maintenance socket accepts a durable hold and release, never a command or a filesystem path.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"

	"sync"
	"syscall"
	"time"
)

var idPattern = regexp.MustCompile("^[a-f0-9]{32}$")

type supervisor struct {
	mu                      sync.Mutex
	bin, root, hold, socket string
	cmd                     *exec.Cmd
	done                    chan error
	held                    string
	stopping                bool
}

func syncdir(path string) error {
	f, e := os.Open(path)
	if e != nil {
		return e
	}
	defer f.Close()
	return f.Sync()
}
func (s *supervisor) start(private bool) error {
	c := exec.Command(s.bin)
	c.Stdout = os.Stdout
	c.Stderr = os.Stderr
	c.Env = os.Environ()
	if private {
		c.Env = append(c.Env, "ZO_HTTP_ADDR=127.0.0.1", "ZO_HTTP_PORT=15080", "ZO_GRPC_ADDR=127.0.0.1", "ZO_GRPC_PORT=15081", "ZO_FILE_PUSH_INTERVAL=1", "ZO_MAX_FILE_RETENTION_TIME=1")
	}
	if e := c.Start(); e != nil {
		return e
	}
	s.cmd = c
	s.done = make(chan error, 1)
	done := s.done
	go func() { done <- c.Wait(); close(done) }()
	return nil
}
func (s *supervisor) stop(ctx context.Context) error {
	if s.cmd == nil {
		return nil
	}
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	select {
	case e := <-s.done:
		s.cmd = nil
		return e
	case <-ctx.Done():
		return ctx.Err()
	}
}
func (s *supervisor) pending() (bool, error) {
	for _, dir := range []string{"logs", "files"} {
		root := filepath.Join(s.root, "wal", dir)
		e := filepath.WalkDir(root, func(path string, d os.DirEntry, e error) error {
			if errors.Is(e, os.ErrNotExist) && path == root {
				return nil
			}
			if e != nil {
				return e
			}
			if !d.IsDir() {
				return errPending
			}
			return nil
		})
		if errors.Is(e, errPending) {
			return true, nil
		}
		if e != nil {
			return false, e
		}
	}
	return false, nil
}

var errPending = errors.New("pending telemetry WAL")

func (s *supervisor) pause(ctx context.Context, id string) error {
	if s.held != "" && s.held != id {
		return errPending
	}
	if s.held == "" {
		f, e := os.OpenFile(s.hold+".new", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		_, e = f.WriteString(id)
		e = errors.Join(e, f.Sync(), f.Close())
		if e != nil {
			return e
		}
		if e = os.Rename(s.hold+".new", s.hold); e != nil {
			return e
		}
		if e = syncdir(filepath.Dir(s.hold)); e != nil {
			return e
		}
		s.held = id
	}
	if e := s.stop(ctx); e != nil {
		return e
	}
	pending, e := s.pending()
	if e != nil || !pending {
		return e
	}
	// Native startup reads its own WAL, including Arrow IPC, emits immutable Parquet and updates
	// the native file list. Public ingest stays closed throughout this bounded local drain.
	if e = s.start(true); e != nil {
		return e
	}
	defer func() {
		if s.cmd != nil {
			c, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_ = s.stop(c)
		}
	}()
	deadline := time.NewTimer(90 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-deadline.C:
			return errPending
		case <-s.done:
			return errPending
		case <-time.After(300 * time.Millisecond):
		}
		pending, e = s.pending()
		if e != nil {
			return e
		}
		if !pending {
			if e = s.stop(ctx); e != nil {
				return e
			}
			if pending, e = s.pending(); e != nil || pending {
				return errPending
			}
			return nil
		}
	}
}

// Wait for the native writer to reopen its own metadata and data before another protected
// phase can stop it. SIGTERM during native startup can otherwise leave recovery pending.
func (s *supervisor) ready(ctx context.Context) error {
	port := os.Getenv("ZO_HTTP_PORT")
	if port == "" {
		port = "5080"
	}
	client := http.Client{Timeout: time.Second}
	limit, cancel := context.WithTimeout(ctx, 55*time.Second)
	defer cancel()
	for {
		q, e := http.NewRequestWithContext(limit, "GET", "http://127.0.0.1:"+port+"/healthz", nil)
		if e != nil {
			return e
		}
		r, e := client.Do(q)
		if e == nil {
			r.Body.Close()
			if r.StatusCode == 200 {
				return nil
			}
		}
		select {
		case <-limit.Done():
			return limit.Err()
		case <-s.done:
			s.cmd = nil
			return errors.New("native telemetry startup failed")
		case <-time.After(150 * time.Millisecond):
		}
	}
}
func (s *supervisor) resume(ctx context.Context, id string) error {
	if s.held == "" {
		return nil
	}
	if s.held != id {
		return errPending
	}
	if s.cmd == nil {
		if e := s.start(false); e != nil {
			return e
		}
	}
	if e := s.ready(ctx); e != nil {
		return e
	}
	if e := os.Remove(s.hold); e != nil && !errors.Is(e, os.ErrNotExist) {
		return e
	}
	if e := syncdir(filepath.Dir(s.hold)); e != nil {
		return e
	}
	s.held = ""
	return nil
}
func (s *supervisor) serve(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopping {
		w.WriteHeader(503)
		return
	}
	if r.Method != "POST" {
		w.WriteHeader(405)
		return
	}
	id := r.Header.Get("X-Decision")
	if !idPattern.MatchString(id) {
		w.WriteHeader(400)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 150*time.Second)
	defer cancel()
	var e error
	switch r.URL.Path {
	case "/pause":
		e = s.pause(ctx, id)
	case "/resume":
		e = s.resume(ctx, id)
	case "/parked":
		if s.held != id || s.cmd != nil {
			e = errPending
		}
	default:
		w.WriteHeader(404)
		return
	}
	if e != nil {
		w.WriteHeader(409)
		return
	}
	w.WriteHeader(200)
	_ = json.NewEncoder(w).Encode(struct{}{})
}
func run() error {
	s := supervisor{bin: "/openobserve", root: os.Getenv("ZO_DATA_DIR"), socket: "/run/observe-control/private/owner.sock"}
	if path := os.Getenv("OBSERVE_NATIVE_EXECUTABLE"); path != "" {
		s.bin = path
	}
	if path := os.Getenv("OBSERVE_CONTROL_SOCKET"); path != "" {
		s.socket = path
	}
	if !filepath.IsAbs(s.root) || !filepath.IsAbs(s.bin) || !filepath.IsAbs(s.socket) {
		return errPending
	}
	journal := filepath.Join(s.root, ".everything-backup")
	s.hold = filepath.Join(journal, "hold")
	for _, dir := range []string{journal, filepath.Dir(s.socket)} {
		if e := os.MkdirAll(dir, 0700); e != nil {
			return e
		}
	}
	if data, e := os.ReadFile(s.hold); e == nil {
		s.held = string(data)
		if !idPattern.MatchString(s.held) {
			return errPending
		}
	} else if !errors.Is(e, os.ErrNotExist) {
		return e
	}
	if st, e := os.Lstat(s.socket); e == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return errPending
		}
		if e = os.Remove(s.socket); e != nil {
			return e
		}
	}
	l, e := net.Listen("unix", s.socket)
	if e != nil {
		return e
	}
	defer l.Close()
	if e = os.Chmod(s.socket, 0660); e != nil {
		return e
	}
	if s.held == "" {
		if e = s.start(false); e != nil {
			return e
		}
	}
	server := &http.Server{Handler: http.HandlerFunc(s.serve), ReadHeaderTimeout: 3 * time.Second}
	go server.Serve(l)
	healthAddr := os.Getenv("OBSERVE_HEALTH_ADDR")
	if healthAddr == "" {
		healthAddr = ":8097"
	}
	health := &http.Server{Addr: healthAddr, ReadHeaderTimeout: 3 * time.Second, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" {
			w.WriteHeader(404)
			return
		}
		// The control loop remains live while the ordinary data port is closed. During normal
		// operation Kubernetes still checks the backend's own health endpoint.
		if _, e := os.Stat(s.hold); e == nil {
			w.WriteHeader(200)
			return
		}
		port := os.Getenv("ZO_HTTP_PORT")
		if port == "" {
			port = "5080"
		}
		c := http.Client{Timeout: time.Second}
		res, e := c.Get("http://127.0.0.1:" + port + "/healthz")
		if e != nil {
			w.WriteHeader(503)
			return
		}
		res.Body.Close()
		w.WriteHeader(res.StatusCode)
	})}
	go health.ListenAndServe()
	term := make(chan os.Signal, 1)
	signal.Notify(term, syscall.SIGTERM, syscall.SIGINT)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-term:
			s.mu.Lock()
			s.stopping = true
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			e = s.stop(ctx)
			cancel()
			s.mu.Unlock()
			return e
		case <-ticker.C:
			s.mu.Lock()
			if s.cmd != nil && s.held == "" {
				select {
				case <-s.done:
					s.mu.Unlock()
					return errors.New("local telemetry process exited")
				default:
				}
			}
			s.mu.Unlock()
		}
	}
}
func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, "The release telemetry supervisor stopped.")
		os.Exit(1)
	}
}
