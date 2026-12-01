// A fixed-purpose unprivileged reader or writer for one catalog-owned app claim.
package main

import (
	disk "everything/backup/src/disk/adapter"
	"net/http"
	"os"
	"syscall"
	"time"
)

func main() {
	syscall.Umask(0077)
	role, token := os.Getenv("BACKUP_DISK_ROLE"), os.Getenv("BACKUP_DISK_TOKEN")
	if (role != "capture" && role != "populate") || len(token) < 32 {
		os.Exit(1)
	}
	d := disk.MountedDisk{Root: "/data", Scratch: "/scratch", Role: role, Token: token}
	server := http.Server{Addr: ":8097", Handler: d.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 11 * time.Minute, WriteTimeout: 11 * time.Minute, MaxHeaderBytes: 4096}
	if server.ListenAndServe() != nil {
		os.Exit(1)
	}
}
