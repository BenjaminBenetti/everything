// Test-only composition roots. Supply disposable mount paths and loopback DNS stand-ins explicitly.
// Each request reaches the same storage implementation and Settings handler as the rendered chart.
package main

import (
	"context"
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
	observe "everything/backup/src/observe/adapter"
	release "everything/backup/src/release/adapter"
	"everything/backup/src/restore/service"
	"everything/backup/src/settings/controller"
)

type observedDriver struct{ release.Driver }

func (d observedDriver) Replace(ctx context.Context, p, rev, key string) error {
	e := d.Driver.Replace(ctx, p, rev, key)
	if e != nil {
		fmt.Fprintln(os.Stderr, "fixture activation:", e)
	}
	return e
}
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
	root := a[1]
	jobs := filepath.Join(root, "jobs")
	journal := filepath.Join(root, "decisions")
	sockets := filepath.Join(root, "owners")
	client := &http.Client{Transport: &http.Transport{}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	driver := release.Driver{Sockets: sockets, Journal: journal, Hosted: map[string]hosted.Peer{}}
	for _, store := range []string{"content", "images"} {
		v := hosted.Volume{Store: store, Root: filepath.Join(root, store), Scratch: filepath.Join(root, "scratch")}
		token := os.Getenv("FIXTURE_ASSET_TOKEN")
		server := httptest.NewServer(hosted.Endpoint(v, token))
		defer server.Close()
		driver.Hosted[store] = hosted.Peer{Store: store, Jobs: jobs, URL: server.URL, Token: token, Client: client}
	}
	for i, store := range []string{"IMAGES", "REALM"} {
		driver.Admission = append(driver.Admission, admission.Peer{URL: a[5+i], Token: os.Getenv("FIXTURE_" + store + "_ADMISSION"), Client: client})
	}
	driver.Observe = &observe.Owner{Enabled: true, Jobs: jobs, URL: a[4], Token: os.Getenv("FIXTURE_OBSERVE_TOKEN"), Client: client}
	driver.Disks = &disk.Owner{Jobs: jobs, Journal: journal, Control: a[2], Namespace: "isolated", Token: os.Getenv("FIXTURE_DISK_TOKEN"), Client: client, ReaderURL: func(string, string) string { return a[3] }}
	manager, e := service.Open(context.Background(), jobs, observedDriver{driver})
	if e != nil {
		return e
	}
	defer manager.Close()
	socket := filepath.Join(root, "helper.sock")
	l, e := net.Listen("unix", socket)
	if e != nil {
		return e
	}
	return http.Serve(l, controller.Handler(manager))
}
