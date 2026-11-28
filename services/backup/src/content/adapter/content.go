// Package adapter verifies the content-addressed files used by FileContentStore.
package adapter

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"regexp"
	"strings"

	volume "everything/backup/src/volume/adapter"
	"everything/backup/src/volume/model"
)

type Reference struct {
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

var hashName = regexp.MustCompile("^[0-9a-f]{64}$")
var prefixName = regexp.MustCompile("^[0-9a-f]{2}$")

type checkedReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r checkedReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(b)
}

// Copy includes all complete content blobs, including old or currently unreferenced bytes.
// Each saved revision/build reference must resolve and every blob must match its path hash.
func Copy(ctx context.Context, source, target string, references []Reference) error {
	return copyContent(ctx, source, target, references, false)
}

// CopyPublished reads the stock PVC, leaving its private restoration journal on the installation.
func CopyPublished(ctx context.Context, source, target string, references []Reference) error {
	return copyContent(ctx, source, target, references, true)
}
func copyContent(ctx context.Context, source, target string, references []Reference, live bool) error {
	pending := map[string]int64{}
	for _, r := range references {
		if !hashName.MatchString(r.SHA256) || r.Size < 0 {
			return errors.New("invalid content reference")
		}
		if prior, ok := pending[r.SHA256]; ok && prior != r.Size {
			return errors.New("inconsistent content sizes")
		}
		pending[r.SHA256] = r.Size
	}
	root, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	defer root.Close()
	err = volume.CopyFrozen(ctx, source, target, func(name string, entry os.DirEntry) (bool, error) {
		if live && name == ".everything-backup" && entry.IsDir() {
			return false, nil
		}
		if live && name == "lost+found" && entry.IsDir() {
			return false, nil
		}
		parts := strings.Split(name, "/")
		if len(parts) == 1 && entry.IsDir() && (name == "incoming" || name == "content") {
			return true, nil
		}
		if len(parts) == 2 && parts[0] == "content" && prefixName.MatchString(parts[1]) && entry.IsDir() {
			return true, nil
		}
		if len(parts) != 3 || parts[0] != "content" || !hashName.MatchString(parts[2]) || parts[1] != parts[2][:2] || !entry.Type().IsRegular() {
			return false, errors.New("app content storage needs review")
		}
		f, err := root.Open(name)
		if err != nil {
			return false, err
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil || !st.Mode().IsRegular() || st.Size() > model.MaxContentBytes || volume.Linked(st) {
			return false, errors.New("unsupported app content file")
		}
		if size, ok := pending[parts[2]]; ok && st.Size() != size {
			return false, errors.New("app content size mismatch")
		}
		h := sha256.New()
		if _, err = io.Copy(h, checkedReader{ctx, f}); err != nil {
			return false, err
		}
		if hex.EncodeToString(h.Sum(nil)) != parts[2] {
			return false, errors.New("app content checksum mismatch")
		}
		delete(pending, parts[2])
		return true, nil
	})
	if err != nil {
		return err
	}
	if len(pending) != 0 {
		return errors.Join(errors.New("app revision content is missing"), volume.RemoveStage(target))
	}
	return nil
}
