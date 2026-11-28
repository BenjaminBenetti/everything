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

	disk "everything/backup/src/disk/adapter"
	hosted "everything/backup/src/hosted/adapter"
	"everything/backup/src/release/adapter"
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
	root, socket := os.Getenv("BACKUP_STAGING"), os.Getenv("BACKUP_SOCKET")
	driver := adapter.Driver{Sockets: os.Getenv("BACKUP_OWNERS"), Journal: os.Getenv("BACKUP_JOURNAL")}
	if os.Getenv("BACKUP_HOSTED_OWNERS") == "stock" {
		driver.Hosted = make(map[string]hosted.Peer)
		client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		token, err := os.ReadFile("/run/backup-peers/disks/token")
		if err != nil {
			return err
		}
		driver.Disks = &disk.Owner{Jobs: root, Journal: driver.Journal, Namespace: os.Getenv("BACKUP_APP_NAMESPACE"), Control: "http://artifact:8081", Token: string(token), Client: client}
		clear(token)
		for _, store := range []string{"content", "images"} {
			token, err := os.ReadFile(filepath.Join("/run/backup-peers", store, "token"))
			if err != nil {
				return err
			}
			driver.Hosted[store] = hosted.Peer{Store: store, Jobs: root, URL: "http://backup-" + store + ":8096", Token: string(token), Client: client}
			clear(token)
		}
	}
	for _, path := range []string{root, driver.Sockets, driver.Journal, socket} {
		if !filepath.IsAbs(path) {
			return errors.New("missing backup configuration")
		}
	}
	for _, path := range []string{root, driver.Journal, filepath.Dir(socket)} {
		if err := os.Mkdir(path, 0700); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
		info, err := os.Lstat(path)
		if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
			return errors.New("private directory required")
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	jobs, err := service.Open(ctx, root, driver)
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
