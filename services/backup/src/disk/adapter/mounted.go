// Package adapter reads an isolated app PVC or populates a newly provisioned candidate claim.
// It never modifies an existing application disk during preview or staging.
package adapter

import (
	"context"
	"crypto/subtle"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"

	"everything/backup/src/archive/codec"
	volume "everything/backup/src/volume/adapter"
)

type MountedDisk struct{ Root, Scratch, Role, Token string }

// The filesystem provider may have created lost+found before the claim was mounted.
// A user-created directory of the same name is ordinary app data.
func providerEntry(e os.DirEntry) bool {
	if e.Name() != "lost+found" || !e.IsDir() {
		return false
	}
	st, err := e.Info()
	if err != nil {
		return false
	}
	native, ok := st.Sys().(*syscall.Stat_t)
	return ok && native.Uid == 0
}
func (d MountedDisk) Capture(ctx context.Context, w io.Writer) error {
	p, err := os.MkdirTemp(d.Scratch, "capture-")
	if err != nil {
		return err
	}
	defer volume.RemoveStage(p)
	err = volume.CopyFrozen(ctx, d.Root, filepath.Join(p, "app-disks"), func(name string, e os.DirEntry) (bool, error) {
		return name != "lost+found" || !providerEntry(e), nil
	})
	if err != nil {
		return err
	}
	_, err = codec.WriteMountedDisk(ctx, p, w)
	return err
}
func (d MountedDisk) Populate(ctx context.Context, r io.Reader) error {
	if err := volume.ValidateMounts(d.Root); err != nil {
		return err
	}
	entries, err := os.ReadDir(d.Root)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if !providerEntry(e) {
			return errors.New("candidate disk is already occupied")
		}
	}
	// No occupant has mounted this new claim. Extract in a freshly allocated subdirectory on that
	// claim and rename its verified children into place, never following an uploaded link.
	p, err := os.MkdirTemp(d.Root, ".backup-candidate-")
	if err != nil {
		return err
	}
	defer volume.RemoveStage(p)
	unpack := filepath.Join(p, "checked")
	if _, err = codec.ReadMountedDisk(ctx, r, unpack); err != nil {
		return err
	}
	from := filepath.Join(unpack, "app-disks")
	entries, err = os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, e := range entries {
		if err = ctx.Err(); err != nil {
			return err
		}
		path := filepath.Join(d.Root, e.Name())
		if _, err = os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			return errors.New("disk provider entry conflicts with restored data")
		}
		if err = os.Rename(filepath.Join(from, e.Name()), path); err != nil {
			return err
		}
	}
	f, err := os.Open(d.Root)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

// One transient pod handles one app, one claim and one direction. No service account is mounted.
func (d MountedDisk) Handler() http.Handler {
	var lock sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(d.Token) < 32 || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+d.Token)) != 1 {
			w.WriteHeader(403)
			return
		}
		if r.Method != "POST" || r.URL.Path != "/"+d.Role || (d.Role != "capture" && d.Role != "populate") {
			w.WriteHeader(404)
			return
		}
		if !lock.TryLock() {
			w.WriteHeader(409)
			return
		}
		defer lock.Unlock()
		ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
		defer cancel()
		if d.Role == "capture" {
			w.Header().Set("Content-Type", "application/x-tar")
			if err := d.Capture(ctx, w); err != nil {
				return
			}
			return
		}
		if err := d.Populate(ctx, http.MaxBytesReader(w, r.Body, codec.MaxTarBytes)); err != nil {
			w.WriteHeader(409)
			return
		}
		w.WriteHeader(204)
	})
}
