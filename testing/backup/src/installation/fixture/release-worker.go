// Test-only composition roots. Supply disposable mount paths and loopback DNS stand-ins explicitly.
// Each request reaches the same storage implementation and Settings handler as the rendered chart.
package main

import (
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"syscall"

	admission "everything/backup/src/admission/adapter"
	disk "everything/backup/src/disk/adapter"
	hosted "everything/backup/src/hosted/adapter"
)

func main() {
	syscall.Umask(0077)
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "synthetic release fixture stopped:", err)
		os.Exit(1)
	}
}
func run() error {
	a := os.Args[1:]
	if a[0] == "admission" {
		upstream, e := url.Parse(a[3])
		if e != nil {
			return e
		}
		gate, e := admission.Open(filepath.Join(a[1], "admission-"+a[2]), a[2], "everything", upstream)
		if e != nil {
			return e
		}
		data := httptest.NewServer(gate)
		defer data.Close()
		control := httptest.NewServer(gate.Control(os.Getenv("FIXTURE_ADMISSION_TOKEN")))
		defer control.Close()
		fmt.Println(data.URL, control.URL)
		select {}
	}
	if a[0] == "disk" {
		d := disk.MountedDisk{Root: a[1], Scratch: a[2], Role: a[3], Token: os.Getenv("FIXTURE_READER_TOKEN")}
		l, e := net.Listen("tcp", "127.0.0.1:0")
		if e != nil {
			return e
		}
		fmt.Println(l.Addr().String())
		return http.Serve(l, d.Handler())
	}
	if a[0] != "hosted" {
		return fmt.Errorf("unknown fixture owner")
	}
	v := hosted.Volume{Store: a[2], Root: filepath.Join(a[1], a[2]), Scratch: filepath.Join(a[1], "scratch")}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	fmt.Println("http://" + l.Addr().String())
	return http.Serve(l, hosted.Endpoint(v, os.Getenv("FIXTURE_ASSET_TOKEN")))
}
