// backup-hosted runs beside the service that owns a stock RWO claim.
package main

import (
	"errors"

	"net/http"
	"os"

	"syscall"
	"time"

	hosted "everything/backup/src/hosted/adapter"
)

func main() {
	syscall.Umask(0077)
	if err := serve(); err != nil {
		os.Stderr.WriteString("The hosted storage owner could not start.\n")
		os.Exit(1)
	}
}
func serve() error {
	store := os.Getenv("BACKUP_STORE")
	token := os.Getenv("BACKUP_PEER_TOKEN")
	if (store != "images" && store != "content") || len(token) < 16 {
		return errors.New("missing hosted owner configuration")
	}
	server := http.Server{ReadHeaderTimeout: 5 * time.Second, ReadTimeout: hosted.OperationTimeout + time.Minute, WriteTimeout: hosted.OperationTimeout + time.Minute, MaxHeaderBytes: 4096, IdleTimeout: 10 * time.Second}
	server.Addr = ":8096"
	v := hosted.Volume{Store: store, Root: "/assets", Scratch: "/scratch"}
	if err := v.Probe(); err != nil {
		return err
	}
	server.Handler = hosted.Endpoint(v, token)
	return server.ListenAndServe()
}
