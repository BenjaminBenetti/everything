package adapter

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"everything/backup/src/archive/codec"
	volume "everything/backup/src/volume/adapter"
	"everything/backup/src/volume/model"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
)

// Owner binds one release workspace PVC and a separate, private directory on its job PVC.
type Owner struct{ Volume, Jobs, Journal string }
type Operation struct {
	ID  string `json:"id"`
	Job string `json:"job"`
}
type move struct {
	ID       string
	Old, New []string
	Phase    string
}

var txID = regexp.MustCompile("^[0-9a-f]{32}$")
var jobDir = regexp.MustCompile("^job-[0-9]+$")
var invalid = errors.New("invalid workspace transaction")

// names returns only workspace entries that may move. Relay sockets belong to this installation.
func names(dir string, allowRelays bool) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var result []string
	for _, entry := range entries {
		n := entry.Name()
		if allowRelays && (n == ".fleet-client" || n == ".ssh-agent") {
			continue
		}
		if (!uuid.MatchString(n) && n != "shared" && !(allowRelays && n == partialUploads)) || !entry.IsDir() {
			return nil, invalid
		}
		result = append(result, n)
	}
	if !slices.Contains(result, "shared") {
		return nil, invalid
	}
	return result, nil
}

// Walk the service catalog's length-delimited rows within the codec's size and entry limits.
func readRows(file string, visit func([]byte) error) error {
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReader(f)
	for count := 0; ; count++ {
		var n uint32
		err := binary.Read(r, binary.BigEndian, &n)
		if err == io.EOF {
			return nil
		}
		if err != nil || n < 1 || n > 16<<20 || count >= model.MaxEntries {
			return invalid
		}
		data := make([]byte, n)
		if _, err := io.ReadFull(r, data); err != nil {
			return err
		}
		if err := visit(data); err != nil {
			return err
		}
	}
}

// Catalog UUIDs, including every teammate with an empty workspace, are authoritative.
func teammateIDs(p string) ([]string, error) {
	var ids []string
	err := readRows(filepath.Join(p, "everything", "agents.rows"), func(data []byte) error {
		var row struct{ ID string }
		if json.Unmarshal(data, &row) != nil || !uuid.MatchString(row.ID) {
			return invalid
		}
		ids = append(ids, row.ID)
		return nil
	})
	return ids, err
}

var attachmentName = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$")

// Check published references against a private copied tree, where Copy has already rejected
// links and special files. Unfinished uploads from older archives are discarded by the catalog.
func verifyAttachments(p, tree string) error {
	return readRows(filepath.Join(p, "everything", "attachments.rows"), func(data []byte) error {
		var row struct {
			ID, Path, Status string
			Agent            string `json:"agent_id"`
			Size             *int64
		}
		if json.Unmarshal(data, &row) != nil {
			return invalid
		}
		if row.Status == "uploading" {
			return nil
		}
		name := filepath.Base(row.Path)
		if row.Status != "ready" || row.Size == nil || !uuid.MatchString(row.ID) || !uuid.MatchString(row.Agent) || !attachmentName.MatchString(name) {
			return invalid
		}
		rel := filepath.Join(row.Agent, "attachments", row.ID, name)
		if row.Path != "/workspace/"+rel {
			return invalid
		}
		info, err := os.Lstat(filepath.Join(tree, rel))
		if err != nil || !info.Mode().IsRegular() || info.Size() != *row.Size {
			return errors.New("a saved attachment file is missing or incomplete")
		}
		return nil
	})
}

func copySaved(ctx context.Context, projection, source, target string, ids []string) error {
	if err := Copy(ctx, source, target, ids); err != nil {
		return err
	}
	return verifyAttachments(projection, target)
}

func syncDirs(paths ...string) error {
	for _, p := range paths {
		d, err := os.Open(p)
		if err != nil {
			return err
		}
		err = errors.Join(d.Sync(), d.Close())
		if err != nil {
			return err
		}
	}
	return nil
}
func exists(p string) (bool, error) {
	_, err := os.Lstat(p)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
func (o Owner) record(j move) error {
	b, err := json.Marshal(j)
	if err != nil {
		return err
	}
	p := filepath.Join(o.Journal, "move")
	f, err := os.OpenFile(p+".tmp", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err = os.Rename(p+".tmp", p); err != nil {
		return err
	}
	return syncDirs(o.Journal)
}
func (o Owner) resolve(ctx context.Context, id string, commit bool) error {
	path := filepath.Join(o.Journal, "move")
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var j move
	if json.Unmarshal(b, &j) != nil || j.ID != id {
		return invalid
	}
	for i, ls := range [][]string{j.Old, j.New} {
		for _, name := range ls {
			if name != "shared" && !uuid.MatchString(name) && !(i == 0 && name == partialUploads) {
				return invalid
			}
		}
	}
	arena := filepath.Join(o.Volume, ".everything-restore-"+id)
	if commit {
		if j.Phase == "prepared" {
			if err = moveAll(ctx, j.Old, o.Volume, filepath.Join(arena, "old")); err != nil {
				return err
			}
			j.Phase = "moved"
			if err = o.record(j); err != nil {
				return err
			}
		}
		if j.Phase == "moved" {
			if err = moveAll(ctx, j.New, filepath.Join(arena, "new"), o.Volume); err != nil {
				return err
			}
			j.Phase = "installed"
			if err = o.record(j); err != nil {
				return err
			}
		}
		if j.Phase != "installed" {
			return invalid
		}
	} else if j.Phase != "preparing" && j.Phase != "prepared" {
		return invalid
	}
	if ok, err := exists(arena); err != nil {
		return err
	} else if ok {
		if err = volume.RemoveStage(arena); err != nil {
			return err
		}
	}
	if err = syncDirs(o.Volume); err != nil {
		return err
	}
	if err = os.Remove(path); err != nil {
		return err
	}
	return syncDirs(o.Journal)
}

func moveAll(ctx context.Context, ls []string, from, to string) error {
	for _, n := range ls {
		if err := ctx.Err(); err != nil {
			return err
		}
		src, dst := filepath.Join(from, n), filepath.Join(to, n)
		a, err := exists(src)
		if err != nil {
			return err
		}
		b, err := exists(dst)
		if err != nil {
			return err
		}
		if a == b {
			return invalid
		}
		if a {
			if err = os.Rename(src, dst); err != nil {
				return err
			}
		}
	}
	return syncDirs(from, to)
}

func (o Owner) inspect(ctx context.Context) (any, error) {
	ls, err := names(o.Volume, true)
	if err != nil {
		return nil, err
	}
	tmp, err := os.MkdirTemp(filepath.Dir(o.Jobs), "workspace-check-")
	if err != nil {
		return nil, err
	}
	defer volume.RemoveStage(tmp)
	ids := slices.DeleteFunc(ls, func(s string) bool { return s == "shared" || s == partialUploads })
	tree := filepath.Join(tmp, "workspaces")
	if err = Copy(ctx, o.Volume, tree, ids); err != nil {
		return nil, err
	}
	h := sha256.New()
	var total codec.Totals
	err = filepath.WalkDir(tree, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if path == tree {
			return nil
		}
		st, err := d.Info()
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(tree, path)
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%d:%s/%d/%d/", len(rel), rel, st.Mode(), st.ModTime().UnixNano())
		if d.IsDir() {
			total.Directories++
			return nil
		}
		total.Files++
		total.Bytes += st.Size()
		fmt.Fprintf(h, "%d:", st.Size())
		f, err := os.Open(path)
		if err != nil {
			return err
		}
		_, err = io.Copy(h, f)
		return errors.Join(err, f.Close())
	})
	return map[string]any{"revision": hex.EncodeToString(h.Sum(nil)), "totals": total}, err
}

// Apply accepts only fixed coordinator operations under a local writer fence.
func (o Owner) Apply(ctx context.Context, verb string, in Operation) (any, error) {
	if verb == "probe" {
		st, err := os.Stat(o.Volume)
		if err != nil || !st.IsDir() {
			return nil, invalid
		}
		return nil, nil
	}
	if !txID.MatchString(in.ID) {
		return nil, invalid
	}
	if verb == "commit" || verb == "abort" {
		return nil, o.resolve(ctx, in.ID, verb == "commit")
	}
	if verb == "inspect" {
		return o.inspect(ctx)
	}
	if !jobDir.MatchString(in.Job) {
		return nil, invalid
	}
	p := filepath.Join(o.Jobs, in.Job, "projection")
	ids, err := teammateIDs(p)
	if err != nil {
		return nil, err
	}
	tree := filepath.Join(p, "workspaces")
	switch verb {
	case "capture":
		return nil, copySaved(ctx, p, o.Volume, tree, ids)
	case "validate", "stage":
		incoming, err := names(tree, false)
		if err != nil {
			return nil, err
		}
		if verb == "validate" {
			tmp, err := os.MkdirTemp(filepath.Dir(o.Jobs), "workspace-check-")
			if err != nil {
				return nil, err
			}
			defer volume.RemoveStage(tmp)
			return nil, copySaved(ctx, p, tree, filepath.Join(tmp, "new"), ids)
		}
		old, err := names(o.Volume, true)
		if err != nil {
			return nil, err
		}
		if pending, err := exists(filepath.Join(o.Journal, "move")); err != nil || pending {
			return nil, invalid
		}
		arena := filepath.Join(o.Volume, ".everything-restore-"+in.ID)
		j := move{ID: in.ID, Old: old, New: incoming, Phase: "preparing"}
		if err = o.record(j); err != nil {
			return nil, err
		}
		if err = os.Mkdir(arena, 0700); err != nil {
			return nil, err
		}
		if err = os.Mkdir(filepath.Join(arena, "old"), 0700); err != nil {
			return nil, err
		}
		if err = copySaved(ctx, p, tree, filepath.Join(arena, "new"), ids); err != nil {
			return nil, err
		}
		if err = syncDirs(arena, o.Volume); err != nil {
			return nil, err
		}
		j.Phase = "prepared"
		return nil, o.record(j)
	default:
		return nil, invalid
	}
}
