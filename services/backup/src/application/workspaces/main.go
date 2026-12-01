// Workspace owner runs separately from the API with only its workspace, private staging and socket.
package main

import (
	"encoding/json"
	"errors"
	workspace "everything/backup/src/workspace/adapter"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

func main() {
	syscall.Umask(0077)
	if serve() != nil {
		os.Stderr.WriteString("The workspace storage owner could not start.\n")
		os.Exit(1)
	}
}
func serve() error {
	o := workspace.Owner{Volume: os.Getenv("BACKUP_WORKSPACE"), Jobs: os.Getenv("BACKUP_STAGING"), Journal: os.Getenv("BACKUP_WORKSPACE_JOURNAL")}
	sockets := os.Getenv("BACKUP_OWNERS")
	for _, path := range []string{o.Volume, o.Jobs, o.Journal, sockets} {
		if !filepath.IsAbs(path) {
			return errors.New("missing workspace configuration")
		}
	}
	dir := filepath.Join(sockets, "workspaces", "private")
	for _, p := range []string{o.Journal, dir} {
		if err := os.Mkdir(p, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	socket := filepath.Join(dir, "owner.sock")
	if st, err := os.Lstat(socket); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return errors.New("invalid socket")
		}
		if err = os.Remove(socket); err != nil {
			return err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	l, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer l.Close()
	var lock sync.Mutex
	server := http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, MaxHeaderBytes: 2048, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || !lock.TryLock() {
			w.WriteHeader(409)
			return
		}
		defer lock.Unlock()
		var in workspace.Operation
		d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
		d.DisallowUnknownFields()
		if d.Decode(&in) != nil || d.Decode(new(any)) != io.EOF {
			w.WriteHeader(400)
			return
		}
		result, err := o.Apply(r.Context(), r.URL.Path[1:], in)
		if err != nil {
			w.WriteHeader(409)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})}
	return server.Serve(l)
}
