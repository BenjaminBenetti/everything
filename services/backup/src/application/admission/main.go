package main

import (
	admission "everything/backup/src/admission/adapter"
	"io"
	"net/http"
	"net/url"
	"os"
	"time"
)

func run() error {
	kind, token := os.Getenv("BACKUP_ADMISSION_STORE"), os.Getenv("BACKUP_ADMISSION_TOKEN")
	listen, upstream := ":5000", "http://127.0.0.1:5001"
	if kind == "realm" {
		listen, upstream = ":8080", "http://127.0.0.1:8082"
	}
	u, _ := url.Parse(upstream)
	g, e := admission.Open("/admission/private", kind, os.Getenv("EVERYTHING_REALM"), u)
	if e != nil {
		return e
	}
	errs := make(chan error, 3)
	go func() {
		s := &http.Server{Addr: listen, Handler: g, ReadHeaderTimeout: 10 * time.Second}
		errs <- s.ListenAndServe()
	}()
	if kind == "realm" {
		go func() {
			h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/health/started", "/health/ready", "/health/live":
				default:
					w.WriteHeader(404)
					return
				}
				c := http.Client{Timeout: 3 * time.Second}
				resp, e := c.Get("http://127.0.0.1:9000" + r.URL.Path)
				if e != nil {
					w.WriteHeader(503)
					return
				}
				defer resp.Body.Close()
				w.WriteHeader(resp.StatusCode)
				_, _ = io.Copy(w, io.LimitReader(resp.Body, 4096))
			})
			s := &http.Server{Addr: ":9001", Handler: h, ReadHeaderTimeout: 4 * time.Second}
			errs <- s.ListenAndServe()
		}()
	}
	go func() {
		s := &http.Server{Addr: ":8098", Handler: g.Control(token), ReadHeaderTimeout: 5 * time.Second}
		errs <- s.ListenAndServe()
	}()
	return <-errs
}
func main() {
	if run() != nil {
		os.Stderr.WriteString("The local storage admission service stopped.\n")
		os.Exit(1)
	}
}
