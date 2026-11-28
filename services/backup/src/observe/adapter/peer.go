// Package adapter transfers only the configured release's retained telemetry data.
package adapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"

	"everything/backup/src/archive/codec"
)

var job = regexp.MustCompile("^job-[0-9]+$")
var decision = regexp.MustCompile("^[a-f0-9]{32}$")
var errProfile = errors.New("OpenObserve storage profile or release owner unavailable")

const maxWire = (64 << 30) + (8 << 20) + 4

type Owner struct {
	Enabled          bool
	Jobs, URL, Token string
	Client           *http.Client
}

func (o Owner) Apply(ctx context.Context, verb, id, jobID string) (any, error) {
	if verb != "probe" && !decision.MatchString(id) {
		return nil, errProfile
	}
	var dir string
	switch verb {
	case "capture", "validate", "stage":
		if !job.MatchString(jobID) {
			return nil, errProfile
		}
		dir = filepath.Join(o.Jobs, jobID, "projection", "telemetry")
	case "probe", "pause", "resume", "commit", "abort", "inspect":
	default:
		return nil, errProfile
	}
	if !o.Enabled {
		// Only the rendered disabled chart chooses this profile; enabled outages never enter here.
		const marker = "OpenObserve disabled\n"
		switch verb {
		case "inspect":
			hash := sha256.Sum256([]byte(marker))
			return map[string]any{"revision": hex.EncodeToString(hash[:]), "totals": codec.Totals{Directories: 1}}, nil
		case "capture":
			if e := os.Mkdir(dir, 0700); e != nil {
				return nil, e
			}
			return nil, os.WriteFile(filepath.Join(dir, "disabled"), []byte(marker), 0600)
		case "validate", "stage":
			entries, e := os.ReadDir(dir)
			if e != nil || len(entries) != 1 || entries[0].Name() != "disabled" {
				return nil, errProfile
			}
			f, e := os.Open(filepath.Join(dir, "disabled"))
			if e != nil {
				return nil, e
			}
			defer f.Close()
			b, e := io.ReadAll(io.LimitReader(f, 32))
			if e != nil || string(b) != marker {
				return nil, errProfile
			}
		}
		return nil, nil
	}
	var payload io.Reader
	if verb == "stage" || verb == "validate" {
		entries, e := os.ReadDir(dir)
		if e != nil || len(entries) != 1 || entries[0].Name() != "retained.oo1" {
			return nil, errProfile
		}
		f, e := os.Open(filepath.Join(dir, "retained.oo1"))
		if e != nil {
			return nil, e
		}
		defer f.Close()
		st, e := f.Stat()
		if e != nil || !st.Mode().IsRegular() || st.Size() > maxWire {
			return nil, errProfile
		}
		payload = f
	}
	q, e := http.NewRequestWithContext(ctx, "POST", o.URL+"/"+verb, payload)
	if e != nil {
		return nil, e
	}
	q.Header.Set("Authorization", "Bearer "+o.Token)
	q.Header.Set("X-Decision", id)
	r, e := o.Client.Do(q)
	if e != nil {
		return nil, e
	}
	defer r.Body.Close()
	if r.StatusCode != 200 {
		return nil, errProfile
	}
	if verb == "capture" {
		if r.ContentLength < 4 || r.ContentLength > maxWire {
			return nil, errProfile
		}
		if e = os.Mkdir(dir, 0700); e != nil {
			return nil, e
		}
		f, e := os.OpenFile(filepath.Join(dir, "retained.oo1"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return nil, e
		}
		n, e := io.CopyN(f, r.Body, r.ContentLength)
		e = errors.Join(e, f.Sync(), f.Close())
		if e != nil || n != r.ContentLength {
			return nil, errProfile
		}
		return nil, nil
	}
	data, e := io.ReadAll(io.LimitReader(r.Body, 16385))
	if e != nil || len(data) > 16384 {
		return nil, errProfile
	}
	if verb == "inspect" {
		var result map[string]any
		if e = json.NewDecoder(bytes.NewReader(data)).Decode(&result); e != nil {
			return nil, e
		}
		return result, nil
	}
	return nil, nil
}
