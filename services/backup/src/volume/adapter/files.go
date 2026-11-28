package adapter

import (
	"context"
	"errors"
	"everything/backup/src/volume/model"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
)

// CopyFrozen copies regular files from a private, immutable local snapshot, preserving modes and
// modification times. It never traverses a nested mount or follows a symlink. The caller owns
// storage classification and grants access only to selected members.
func CopyFrozen(ctx context.Context, source, target string, include func(string, os.DirEntry) (bool, error)) (err error) {
	if err = ValidateMounts(source); err != nil {
		return err
	}
	if err = os.Mkdir(target, 0700); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			err = errors.Join(err, RemoveStage(target))
		}
	}()
	src, err := os.OpenRoot(source)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenRoot(target)
	if err != nil {
		return err
	}
	defer dst.Close()
	t := tree{ctx: ctx, src: src, dst: dst, include: include, target: target}
	if err = t.directory(".", 0700); err != nil {
		return err
	}
	return nil
}

type tree struct {
	ctx      context.Context
	src, dst *os.Root
	include  func(string, os.DirEntry) (bool, error)
	target   string
	entries  int
	bytes    int64
}

func (t *tree) directory(name string, mode os.FileMode) error {
	dir, err := t.src.Open(name)
	if err != nil {
		return err
	}
	defer dir.Close()
	for {
		entries, err := dir.ReadDir(64)
		for _, entry := range entries {
			if err := t.ctx.Err(); err != nil {
				return err
			}
			member := path.Join(name, entry.Name())
			include, err := t.include(member, entry)
			if err != nil {
				return err
			}
			if !include {
				continue
			}
			t.entries++
			if t.entries > model.MaxEntries || len(member) > 4096 || strings.Count(member, "/") > 64 {
				return errors.New("workspace exceeds export limits")
			}
			// Mixed account/host configuration needs explicit classification. Leave it unopened.
			switch entry.Name() {
			case ".kube", ".aws", ".docker", ".codex", ".netrc", ".git-credentials", ".ssh", ".npmrc", ".pypirc":
				return errors.New("workspace has local account configuration to review")
			}
			if strings.HasSuffix(member, "/.pi/auth.json") || strings.HasSuffix(member, "/.config/gh/hosts.yml") {
				return errors.New("workspace has a login cache to review")
			}
			st, err := t.src.Lstat(member)
			if err != nil {
				return err
			}
			if st.Mode()&(os.ModeSetuid|os.ModeSetgid|os.ModeSticky) != 0 {
				return errors.New("special workspace permissions need review")
			}
			if st.IsDir() || st.Mode().IsRegular() {
				if err = CheckAttributes(filepath.Join(t.src.Name(), member)); err != nil {
					return err
				}
			}
			switch {
			case st.IsDir():
				if err = t.dst.Mkdir(member, 0700); err != nil {
					return err
				}
				err = t.directory(member, st.Mode().Perm())
			case st.Mode().IsRegular() && !Linked(st):
				if st.Size() > model.MaxContentBytes-t.bytes {
					return errors.New("workspace exceeds export size")
				}
				t.bytes += st.Size()
				err = t.file(member, st)
			default:
				return errors.New("unsupported workspace link, device or socket")
			}
			if err != nil {
				return err
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return err
		}
	}
	f, err := t.dst.Open(name)
	if err != nil {
		return err
	}
	info, err := dir.Stat()
	if err != nil {
		f.Close()
		return err
	}
	return errors.Join(t.dst.Chtimes(name, info.ModTime(), info.ModTime()), f.Chmod(mode), f.Sync(), f.Close())
}

type cancellableFile struct {
	context.Context
	*os.File
}

func (f cancellableFile) Read(p []byte) (int, error) {
	if err := f.Err(); err != nil {
		return 0, err
	}
	return f.File.Read(p)
}

func (t *tree) file(name string, st os.FileInfo) error {
	if err := ReserveStage(t.target, st.Size()); err != nil {
		return err
	}
	f, err := t.src.Open(name)
	if err != nil {
		return err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !os.SameFile(info, st) {
		return errors.New("workspace changed during capture")
	}
	out, err := t.dst.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, err = io.CopyN(out, cancellableFile{t.ctx, f}, st.Size())
	after, statErr := f.Stat()
	if statErr != nil || after.Size() != st.Size() || after.ModTime() != st.ModTime() {
		err = errors.New("workspace changed during capture")
	}
	if err == nil {
		err = errors.Join(out.Chmod(st.Mode().Perm()), out.Sync())
	}
	if err = errors.Join(err, out.Close()); err != nil {
		return err
	}
	return os.Chtimes(filepath.Join(t.target, name), st.ModTime(), st.ModTime())
}
