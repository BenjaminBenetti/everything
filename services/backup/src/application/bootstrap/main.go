// The maintenance helper listens only on a private Unix socket shared with Everything's API.
package main

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"everything/backup/src/restore/adapter"
	"everything/backup/src/restore/service"
	"everything/backup/src/settings/controller"
)

func main() {
	syscall.Umask(0077)
	if err := serve(); err != nil {
		// Startup errors can contain sensitive filesystem paths. Never log adapter diagnostics.
		os.Stderr.WriteString("The backup helper could not start or recover its staging area.\n")
		os.Exit(1)
	}
}

func serve() error {
	root, program, socket := os.Getenv("BACKUP_STAGING"), os.Getenv("BACKUP_STORAGE_DRIVER"), os.Getenv("BACKUP_SOCKET")
	if !filepath.IsAbs(root) || !filepath.IsAbs(program) || !filepath.IsAbs(socket) {
		return errors.New("missing backup configuration")
	}
	if err := os.Mkdir(root, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	socketDir, err := os.Lstat(filepath.Dir(socket))
	if err != nil || !socketDir.IsDir() || socketDir.Mode().Perm()&0077 != 0 {
		return errors.New("a private socket directory is required")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	jobs, err := service.Open(ctx, root, adapter.Operator{Program: program})
	if err != nil {
		return err
	}
	defer jobs.Close()
	if st, err := os.Lstat(socket); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return errors.New("unexpected socket path")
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
	go func() {
		timer := time.NewTicker(time.Minute)
		defer timer.Stop()
		for range timer.C {
			if err := jobs.Sweep(); err != nil {
				os.Stderr.WriteString("Backup staging needs operator review.\n")
			}
		}
	}()
	server := http.Server{Handler: controller.Handler(jobs), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	return server.Serve(l)
}
