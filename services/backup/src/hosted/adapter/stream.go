package adapter

import (
	"archive/tar"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"slices"

	"everything/backup/src/archive/codec"
	volume "everything/backup/src/volume/adapter"
	"everything/backup/src/volume/model"
)

type checked struct {
	context.Context
	io.Reader
}

func (r checked) Read(b []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(b)
}

func blobPath(store, hash string) string {
	if store == "content" {
		return path.Join("content", hash[:2], hash)
	}
	return path.Join("blobs", "sha256", hash[:2], hash, "data")
}

func blobHash(store, name string) (string, error) {
	if store == "images" && path.Dir(name) == "tags" && digest.MatchString(path.Base(name)) {
		return path.Base(name), nil
	}
	hash := path.Base(name)
	if store == "images" {
		hash = path.Base(path.Dir(name))
	}
	if !digest.MatchString(hash) || blobPath(store, hash) != name {
		return "", errors.New("unexpected hosted blob address")
	}
	return hash, nil
}

// walkFiles traverses regular files and directories only, with a bounded sorted directory listing.
// Distribution blobs may be shared by multiple tags. Only caller-selected subtrees are visited.
func walkFiles(ctx context.Context, root string, visit func(string, fs.FileInfo) error) error {
	if err := volume.ValidateMounts(root); err != nil {
		return err
	}
	var entries int
	var size int64
	var walk func(string, int) error
	walk = func(rel string, depth int) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if depth > 16 {
			return errors.New("hosted storage directory depth exceeded")
		}
		p := filepath.Join(root, rel)
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		entries++
		if entries > model.MaxEntries {
			return errors.New("hosted store entry limit exceeded")
		}
		if !info.IsDir() {
			if !info.Mode().IsRegular() || info.Size() > model.MaxContentBytes-size {
				return errors.New("unsupported hosted storage entry or size")
			}
			size += info.Size()
			return visit(rel, info)
		}
		// Bound memory even if an unexpected directory has millions of entries.
		d, err := os.Open(p)
		if err != nil {
			return err
		}
		items, err := d.ReadDir(model.MaxEntries - entries + 1)
		closeErr := d.Close()
		if err != nil && err != io.EOF {
			return err
		}
		if closeErr != nil {
			return closeErr
		}
		if len(items) > model.MaxEntries-entries {
			return errors.New("hosted store entry limit exceeded")
		}
		slices.SortFunc(items, func(a, b os.DirEntry) int { return cmp.Compare(a.Name(), b.Name()) })
		for _, entry := range items {
			if err = walk(filepath.Join(rel, entry.Name()), depth+1); err != nil {
				return err
			}
		}
		return nil
	}
	return walk(".", 0)
}

// WriteBlobs streams one standard tar of addressed files. A terminal inventory detects truncation
// after any complete member, including a failure in the producer after HTTP headers were sent.
func WriteBlobs(ctx context.Context, w io.Writer, dir, store string) error {
	tw := tar.NewWriter(w)
	var total codec.Totals
	err := walkFiles(ctx, dir, func(name string, info fs.FileInfo) error {
		hash, err := blobHash(store, name)
		if err != nil {
			return err
		}
		if err = tw.WriteHeader(&tar.Header{Name: name, Mode: 0600, Size: info.Size(), Typeflag: tar.TypeReg, Format: tar.FormatUSTAR}); err != nil {
			return err
		}
		f, err := os.Open(filepath.Join(dir, name))
		if err != nil {
			return err
		}
		h := sha256.New()
		_, err = io.CopyN(io.MultiWriter(tw, h), checked{ctx, f}, info.Size())
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
		if hex.EncodeToString(h.Sum(nil)) != hash {
			return errors.New("hosted blob integrity check failed")
		}
		total.Files++
		total.Bytes += info.Size()
		return nil
	})
	if err != nil {
		return err
	}
	end := fmt.Sprintf("%d %d", total.Files, total.Bytes)
	if err = tw.WriteHeader(&tar.Header{Name: "inventory.end", Mode: 0600, Typeflag: tar.TypeReg, Size: int64(len(end)), Format: tar.FormatUSTAR}); err != nil {
		return err
	}
	if _, err = io.WriteString(tw, end); err != nil {
		return err
	}
	return tw.Close()
}

// ReadBlobs never creates an archive-selected path. Every member must name exactly its SHA-256
// address in the configured store. Partial streams leave only files in the caller's private stage.
func ReadBlobs(ctx context.Context, src io.Reader, dir, store string) error {
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	input := checked{ctx, src}
	tr := tar.NewReader(input)
	var files int
	var bytes int64
	for {
		h, err := tr.Next()
		if err != nil {
			return errors.New("incomplete hosted asset stream")
		}
		if h.Typeflag != tar.TypeReg || h.Format != tar.FormatUSTAR {
			return errors.New("unsupported hosted tar member")
		}
		if h.Name == "inventory.end" {
			end := fmt.Sprintf("%d %d", files, bytes)
			if h.Size != int64(len(end)) {
				return errors.New("incomplete hosted inventory")
			}
			data, err := io.ReadAll(tr)
			if err != nil || string(data) != end {
				return errors.New("incomplete hosted inventory")
			}
			if _, err = tr.Next(); err != io.EOF {
				return errors.New("extra hosted members")
			}
			tail, err := io.ReadAll(io.LimitReader(input, 1))
			if err != nil || len(tail) != 0 {
				return errors.New("unexpected hosted stream suffix")
			}
			return nil
		}
		hash, err := blobHash(store, h.Name)
		if err != nil {
			return err
		}
		if files >= model.MaxEntries || h.Size < 0 || h.Size > model.MaxContentBytes-bytes {
			return errors.New("hosted store exceeds the supported inventory size")
		}
		name := filepath.Join(dir, blobPath(store, hash))
		if store == "images" && path.Dir(h.Name) == "tags" {
			if h.Size > maxInventoryBytes {
				return errors.New("retained image index too large")
			}
			name = filepath.Join(dir, "tags", hash)
		}
		if err = os.MkdirAll(filepath.Dir(name), 0700); err != nil {
			return err
		}
		if err = volume.ReserveStage(dir, h.Size); err != nil {
			return err
		}
		f, err := os.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		sum := sha256.New()
		_, err = io.CopyN(io.MultiWriter(f, sum), tr, h.Size)
		if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
			return err
		}
		if hex.EncodeToString(sum.Sum(nil)) != hash {
			return errors.New("hosted blob checksum mismatch")
		}
		files++
		bytes += h.Size
	}
}

func inspectTree(ctx context.Context, root string) (any, error) {
	h := sha256.New()
	t := codec.Totals{Directories: 1}
	if _, err := os.Lstat(root); !errors.Is(err, os.ErrNotExist) {
		if err != nil {
			return nil, err
		}
		if err = walkFiles(ctx, root, func(name string, info fs.FileInfo) error {
			fmt.Fprintf(h, "%d:%s:%d:", len(name), name, info.Size())
			f, err := os.Open(filepath.Join(root, name))
			if err != nil {
				return err
			}
			_, err = io.CopyN(h, checked{ctx, f}, info.Size())
			t.Files++
			t.Bytes += info.Size()
			return errors.Join(err, f.Close())
		}); err != nil {
			return nil, err
		}
	}
	return map[string]any{"revision": hex.EncodeToString(h.Sum(nil)), "totals": t}, nil
}
