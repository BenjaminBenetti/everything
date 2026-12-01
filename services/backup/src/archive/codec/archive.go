package codec

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	volume "everything/backup/src/volume/adapter"
	"everything/backup/src/volume/model"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"os"
	"path"
	"strings"
	"time"
	"unicode/utf8"
)

// The archive accepts a private, immutable logical projection supplied by the storage owner.
// These are logical namespaces, never mount names or absolute paths supplied by an upload.
var stores = [...]string{"everything", "workspaces", "artifacts", "content", "images", "app-disks", "app-databases", "credentials", "realm", "fleet-definitions", "telemetry"}

const MaxEntries = model.MaxEntries
const MaxContentBytes = model.MaxContentBytes
const MaxTarBytes = MaxContentBytes + 4<<30
const manifestPath = "everything-manifest.json"

type Totals struct {
	Files       int   `json:"files"`
	Directories int   `json:"directories"`
	Bytes       int64 `json:"bytes"`
}

// Inventory contains only counts and an ordered checksum. File names and data remain encrypted.
type Inventory struct {
	Version int               `json:"version"`
	Stores  map[string]Totals `json:"stores"`
	SHA256  string            `json:"sha256"`
}

type accounting struct {
	metadataBytes int
	inventory     Inventory
	digest        hash.Hash
	count         int
	bytes         int64
	roots         map[string]bool
}

func newAccounting(required []string) *accounting {
	a := &accounting{inventory: Inventory{Version: 1, Stores: map[string]Totals{}}, digest: sha256.New(), roots: map[string]bool{}}
	for _, s := range required {
		a.inventory.Stores[s] = Totals{}
	}
	return a
}

// admit validates a logical path and accounts for it before reading or writing its payload.
func (a *accounting) admit(name string, directory bool, size int64) error {
	if !fs.ValidPath(name) || name == "." || !utf8.ValidString(name) || len(name) > 4096 || strings.ContainsAny(name, "\\\x00\r\n") || strings.Count(name, "/") > 64 {
		return errors.New("unsupported backup member path")
	}
	store, _, nested := strings.Cut(name, "/")
	total, ok := a.inventory.Stores[store]
	if !ok || (!nested && (!directory || a.roots[store])) || (nested && !a.roots[store]) {
		return errors.New("unclassified or incomplete backup store")
	}
	if !nested {
		a.roots[store] = true
	}
	a.metadataBytes += len(name) + 64
	if a.metadataBytes > 32<<20 {
		return errors.New("backup path metadata exceeds the size limit")
	}
	a.count++
	if size < 0 || size > MaxContentBytes-a.bytes || a.count > MaxEntries || (directory && size != 0) {
		return errors.New("backup inventory exceeds supported limits")
	}
	a.bytes += size
	if directory {
		total.Directories++
	} else {
		total.Files++
	}
	total.Bytes += size
	a.inventory.Stores[store] = total
	return nil
}

func (a *accounting) record(name string, mode int64, size int64, directory bool, mtime time.Time, sum []byte) {
	// Length-prefixing the name keeps the checksum unambiguous for arbitrary UTF-8 filenames.
	fmt.Fprintf(a.digest, "%d:%s:%d:%d:%t:%d.%09d:", len(name), name, mode, size, directory, mtime.Unix(), mtime.Nanosecond())
	a.digest.Write(sum)
}

func (a *accounting) finish() (Inventory, error) {
	if len(a.roots) != len(a.inventory.Stores) {
		return Inventory{}, errors.New("required backup stores are missing")
	}
	a.inventory.SHA256 = hex.EncodeToString(a.digest.Sum(nil))
	return a.inventory, nil
}

// checkingReader interrupts file-sized copies at ordinary I/O boundaries.
type checkingReader struct {
	ctx context.Context
	r   io.Reader
}

func (r checkingReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

// Export writes one encrypted file. The caller owns the immutable source and discards partial output.
func Export(ctx context.Context, dir string, dst io.Writer, key string) (Inventory, error) {
	enc, err := newEncoder(dst, key)
	if err != nil {
		return Inventory{}, err
	}
	inv, err := writeTar(ctx, dir, enc, stores[:])
	if err != nil {
		return Inventory{}, err
	}
	return inv, enc.finish()
}

// WriteMountedDisk writes an uncompressed, self-checking tree to the release-private disk
// channel. The user file is compressed once, after the disk has been copied.
func WriteMountedDisk(ctx context.Context, projection string, w io.Writer) (Inventory, error) {
	return writeTar(ctx, projection, w, []string{"app-disks"})
}
func writeTar(ctx context.Context, dir string, dst io.Writer, required []string) (Inventory, error) {
	if err := volume.ValidateMounts(dir); err != nil {
		return Inventory{}, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return Inventory{}, err
	}
	defer root.Close()
	tw := tar.NewWriter(dst)
	a := newAccounting(required)
	err = walk(ctx, root, ".", func(name string, info fs.FileInfo) error {
		if info.Mode()&(fs.ModeSetuid|fs.ModeSetgid|fs.ModeSticky) != 0 {
			return errors.New("special filesystem permissions require review")
		}
		mode := int64(info.Mode().Perm())
		size := info.Size()
		dir := info.IsDir()
		if dir {
			size = 0
		} else if !info.Mode().IsRegular() || volume.Linked(info) {
			return errors.New("storage contains an unsupported link, socket or device")
		}
		if err := volume.CheckAttributes(path.Join(root.Name(), name)); err != nil {
			return err
		}
		if err := a.admit(name, dir, size); err != nil {
			return err
		}
		h := &tar.Header{Name: name, Mode: mode, Size: size, ModTime: info.ModTime(), Typeflag: tar.TypeReg, Format: tar.FormatPAX}
		if dir {
			h.Typeflag = tar.TypeDir
		}
		if err := tw.WriteHeader(h); err != nil {
			return err
		}
		digest := sha256.New()
		if !dir {
			file, err := root.Open(name)
			if err != nil {
				return err
			}
			defer file.Close()
			before, err := file.Stat()
			if err != nil || !os.SameFile(before, info) {
				return errors.New("snapshot changed during export")
			}
			if _, err = io.CopyN(io.MultiWriter(tw, digest), checkingReader{ctx, file}, size); err != nil {
				return err
			}
			after, err := file.Stat()
			if err != nil || after.Size() != size || after.ModTime() != before.ModTime() {
				return errors.New("snapshot changed during export")
			}
		}
		a.record(name, mode, size, dir, info.ModTime(), digest.Sum(nil))
		return nil
	})
	if err != nil {
		return Inventory{}, err
	}
	inventory, err := a.finish()
	if err != nil {
		return Inventory{}, err
	}
	manifest, err := json.Marshal(inventory)
	if err != nil {
		return Inventory{}, err
	}
	if err = tw.WriteHeader(&tar.Header{Name: manifestPath, Mode: 0600, Size: int64(len(manifest)), Typeflag: tar.TypeReg}); err != nil {
		return Inventory{}, err
	}
	if _, err = tw.Write(manifest); err != nil {
		return Inventory{}, err
	}
	if err = tw.Close(); err != nil {
		return Inventory{}, err
	}
	return inventory, nil
}

// walk enumerates in bounded batches, refuses nested mounts (including bind mounts on Linux),
// and never follows links. Projection roots are private to the storage adapter.
func walk(ctx context.Context, root *os.Root, at string, visit func(string, fs.FileInfo) error) error {
	dir, err := root.Open(at)
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		entries, err := dir.ReadDir(64)
		for _, e := range entries {
			if err := ctx.Err(); err != nil {
				return err
			}
			name := path.Join(at, e.Name())
			info, err := root.Lstat(name)
			if err != nil {
				return err
			}
			if err = visit(name, info); err != nil {
				return err
			}
			if info.IsDir() {
				if err = walk(ctx, root, name, visit); err != nil {
					return err
				}
			}
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

// Extract writes to a newly created private staging directory and removes it on every error.
// It never applies database statements, invokes hooks, or changes a live destination.
func Extract(ctx context.Context, src io.Reader, staging string, key string) (inv Inventory, err error) {
	dec, err := newDecoder(src, key)
	if err != nil {
		return Inventory{}, err
	}
	inv, err = readTar(ctx, dec, staging, stores[:])
	if err == nil && !dec.done {
		return Inventory{}, errors.Join(ErrIntegrity, volume.RemoveStage(staging))
	}
	return inv, err
}

// ReadMountedDisk validates the disk stream into a newly created private directory.
func ReadMountedDisk(ctx context.Context, src io.Reader, staging string) (Inventory, error) {
	return readTar(ctx, src, staging, []string{"app-disks"})
}
func readTar(ctx context.Context, src io.Reader, staging string, required []string) (inv Inventory, err error) {
	if err = os.Mkdir(staging, 0700); err != nil {
		return Inventory{}, err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, volume.RemoveStage(staging))
		}
	}()
	root, err := os.OpenRoot(staging)
	if err != nil {
		return Inventory{}, err
	}
	defer root.Close()
	tr := tar.NewReader(checkingReader{ctx, src})
	type directoryMode struct {
		name  string
		mode  fs.FileMode
		mtime time.Time
	}
	var directories []directoryMode
	a := newAccounting(required)
	for {
		h, err := tr.Next()
		if err != nil {
			return Inventory{}, ErrIntegrity
		}
		if h.Name == manifestPath {
			inventory, err := a.finish()
			if err != nil {
				return Inventory{}, err
			}
			if h.Typeflag != tar.TypeReg || h.Size < 1 || h.Size > 16<<10 {
				return Inventory{}, ErrIntegrity
			}
			want, _ := json.Marshal(inventory)
			actual, err := io.ReadAll(tr)
			if err != nil || !bytes.Equal(actual, want) {
				return Inventory{}, ErrIntegrity
			}
			if _, err = tr.Next(); err != io.EOF {
				return Inventory{}, ErrIntegrity
			}
			// tar.Reader accepts EOF at its own two zero blocks. Require the encrypted end marker too.
			var extra [1]byte
			if n, err := io.ReadFull(src, extra[:]); n != 0 || err != io.EOF {
				return Inventory{}, ErrIntegrity
			}
			for i := len(directories) - 1; i >= 0; i-- {
				d := directories[i]
				f, err := root.Open(d.name)
				if err != nil {
					return Inventory{}, err
				}
				err = errors.Join(root.Chtimes(d.name, d.mtime, d.mtime), f.Chmod(d.mode), f.Sync(), f.Close())
				if err != nil {
					return Inventory{}, err
				}
			}
			return inventory, nil
		}
		dir := h.Typeflag == tar.TypeDir
		if (!dir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || h.Mode < 0 || h.Mode > 0777 {
			return Inventory{}, ErrIntegrity
		}
		for k := range h.PAXRecords {
			if k != "path" && k != "size" && k != "mtime" {
				return Inventory{}, ErrIntegrity
			}
		}
		if err = a.admit(h.Name, dir, h.Size); err != nil {
			return Inventory{}, err
		}
		if err = volume.ReserveStage(staging, h.Size+4096); err != nil {
			return Inventory{}, err
		}
		digest := sha256.New()
		if dir {
			directories = append(directories, directoryMode{h.Name, fs.FileMode(h.Mode), h.ModTime})
			if err = root.Mkdir(h.Name, 0700); err != nil {
				return Inventory{}, err
			}
		} else {
			f, err := root.OpenFile(h.Name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				return Inventory{}, err
			}
			_, copyErr := io.CopyN(io.MultiWriter(f, digest), tr, h.Size)
			// File data is private beneath the 0700 stage. Preserve executable bits for workspace tools.
			if copyErr == nil {
				copyErr = errors.Join(root.Chtimes(h.Name, h.ModTime, h.ModTime), f.Chmod(fs.FileMode(h.Mode)))
			}
			if copyErr == nil {
				copyErr = f.Sync()
			}
			if err = errors.Join(copyErr, f.Close()); err != nil {
				return Inventory{}, err
			}
		}
		a.record(h.Name, h.Mode, h.Size, dir, h.ModTime, digest.Sum(nil))
	}
}
