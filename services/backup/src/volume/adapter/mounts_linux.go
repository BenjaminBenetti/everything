// Package adapter verifies the boundaries of frozen Linux volume trees.
package adapter

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

// validateMounts checks mountinfo because st_dev cannot distinguish a bind mount of the
// same filesystem. The operator supplies a frozen, private projection during this check.
func ValidateMounts(dir string) error { return checkMounts(dir, false) }

func checkMounts(dir string, includeRoot bool) error {
	base, err := filepath.EvalSymlinks(dir)
	if err != nil {
		return err
	}
	base, err = filepath.Abs(base)
	if err != nil {
		return err
	}
	if base == string(filepath.Separator) {
		return errors.New("expected a classified storage directory")
	}
	f, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return errors.New("cannot classify snapshot mounts")
	}
	defer f.Close()
	s := bufio.NewScanner(f)
	for s.Scan() {
		fields := strings.Fields(s.Text())
		if len(fields) < 6 {
			return errors.New("cannot classify snapshot mounts")
		}
		mount, err := strconv.Unquote(`"` + strings.ReplaceAll(fields[4], `"`, `\"`) + `"`)
		if err != nil {
			return errors.New("cannot classify snapshot mounts")
		}
		if (includeRoot && mount == base) || strings.HasPrefix(mount, base+string(filepath.Separator)) {
			return errors.New("nested storage needs a backup adapter")
		}
	}
	return s.Err()
}

func Linked(info os.FileInfo) bool {
	st, ok := info.Sys().(*syscall.Stat_t)
	return !ok || st.Nlink != 1
}

var ErrSpace = errors.New("insufficient private staging space")

// ReserveStage retains an operator recovery margin on the local filesystem, even for a highly
// compressible member that is much larger than the uploaded encrypted file.
func ReserveStage(dir string, content int64) error {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dir, &st); err != nil {
		return err
	}
	if content > int64(st.Bavail)*st.Bsize-(64<<20) {
		return ErrSpace
	}
	return nil
}

// RemoveStage removes an owned temporary tree. Refuse mounted content, including a mount at
// the stage itself. Read-only workspace directory modes may have been restored during extraction.
func RemoveStage(dir string) error {
	st, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !st.IsDir() {
		return errors.New("unexpected staging path")
	}
	if err = checkMounts(dir, true); err != nil {
		return err
	}
	if err = filepath.WalkDir(dir, func(name string, entry os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			return os.Chmod(name, 0700)
		}
		return nil
	}); err != nil {
		return err
	}
	return os.RemoveAll(dir)
}

// CheckAttributes requires explicit handling of ACLs, capabilities or application xattrs.
// Linux applies its own SELinux label on creation according to destination policy.
func CheckAttributes(name string) error {
	n, err := syscall.Listxattr(name, nil)
	if err == syscall.ENOTSUP {
		return nil
	}
	if err != nil {
		return err
	}
	if n == 0 {
		return nil
	}
	if n > 65536 {
		return errors.New("filesystem metadata requires review")
	}
	buf := make([]byte, n)
	n, err = syscall.Listxattr(name, buf)
	if err != nil {
		return err
	}
	for _, key := range strings.Split(string(buf[:n]), "\x00") {
		if key != "" && key != "security.selinux" {
			return errors.New("filesystem metadata requires review")
		}
	}
	return nil
}
