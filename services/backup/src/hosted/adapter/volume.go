package adapter

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	content "everything/backup/src/content/adapter"
	image "everything/backup/src/image/adapter"
	volume "everything/backup/src/volume/adapter"
)

const distribution = "docker/registry/v2"
const repositories = distribution + "/repositories/artifacts"

// Volume is installed in the pod that already owns this RWO claim. Scratch is on a different
// private volume. Only the fixed managed directory is exchanged after the coordinator's decision.
type Volume struct{ Store, Root, Scratch string }

func (v Volume) live() string {
	if v.Store == "content" {
		return filepath.Join(v.Root, "content")
	}
	return filepath.Join(v.Root, repositories)
}

func (v Volume) Probe() error {
	if v.Store != "content" && v.Store != "images" {
		return errors.New("unsupported release storage owner")
	}
	for _, p := range []string{v.Root, v.Scratch} {
		st, err := os.Lstat(p)
		if err != nil || !st.IsDir() {
			return errors.New("hosted storage volume unavailable")
		}
	}
	return volume.ValidateMounts(v.Root)
}

var tagPath = regexp.MustCompile("^([0-9a-f]{32})/_manifests/tags/build-([1-9][0-9]*)/current/link$")
var ownedLink = regexp.MustCompile("^[0-9a-f]{32}/(?:_layers/sha256/[0-9a-f]{64}|_manifests/(?:revisions/sha256/[0-9a-f]{64}|tags/build-[1-9][0-9]*/(?:current|index/sha256/[0-9a-f]{64})))/link$")

// Reject an unfinished push or unclassified repository under the app namespace. Capture also
// confirms every published build tag has a catalog owner. Other top-level repositories stay closed.
func (v Volume) checkRepositories(ctx context.Context, inv *Inventory) error {
	live := v.live()
	present, err := exists(live)
	if err != nil || !present {
		return err
	}
	tags := map[string]string{}
	if inv != nil {
		for _, ref := range inv.Images {
			tags[fmt.Sprintf("%s/_manifests/tags/build-%d/current/link", strings.ReplaceAll(ref.ArtifactID, "-", ""), ref.Build)] = ref.Digest
		}
	}
	return walkFiles(ctx, live, func(name string, info fs.FileInfo) error {
		if !ownedLink.MatchString(name) || info.Size() != 71 {
			return errors.New("unclassified hosted repository or active image upload")
		}
		if inv != nil && tagPath.MatchString(name) {
			link, err := os.ReadFile(filepath.Join(live, name))
			if err != nil {
				return err
			}
			if expected, known := tags[name]; known && expected != string(link) {
				return errors.New("hosted image tag has no matching saved build")
			}
		}
		return nil
	})
}

// Retained tags can outlive build history retention. They stay bound to an existing dynamic
// app ID, and each is resolved by digest through the same native closure verifier.
func retained(inv Inventory, refs []image.Image) error {
	owned := map[string]bool{}
	for _, id := range inv.Apps {
		owned[id] = true
	}
	seen := map[string]bool{}
	for _, ref := range inv.Images {
		owned[ref.ArtifactID] = true
		seen[fmt.Sprintf("%s/%d", ref.ArtifactID, ref.Build)] = true
	}
	if len(refs)+len(inv.Images) > maxReferences {
		return errors.New("too many retained image tags")
	}
	for _, r := range refs {
		key := fmt.Sprintf("%s/%d", r.ArtifactID, r.Build)
		if !owned[r.ArtifactID] || !uuid.MatchString(r.ArtifactID) || r.Build < 1 || len(r.Digest) != 71 || !strings.HasPrefix(r.Digest, "sha256:") || !digest.MatchString(r.Digest[7:]) || seen[key] {
			return errors.New("unbound retained app image")
		}
		seen[key] = true
	}
	return nil
}
func (v Volume) extraTags(ctx context.Context, inv Inventory) ([]image.Image, error) {
	var extra []image.Image
	known := map[string]bool{}
	for _, r := range inv.Images {
		known[fmt.Sprintf("%s/%d", strings.ReplaceAll(r.ArtifactID, "-", ""), r.Build)] = true
	}
	if ok, e := exists(v.live()); !ok || e != nil {
		return nil, e
	}
	e := walkFiles(ctx, v.live(), func(name string, _ fs.FileInfo) error {
		match := tagPath.FindStringSubmatch(name)
		if match == nil || known[match[1]+"/"+match[2]] {
			return nil
		}
		n, e := strconv.Atoi(match[2])
		if e != nil {
			return e
		}
		buf, e := os.ReadFile(filepath.Join(v.live(), name))
		if e != nil {
			return e
		}
		id := match[1]
		id = id[:8] + "-" + id[8:12] + "-" + id[12:16] + "-" + id[16:20] + "-" + id[20:]
		extra = append(extra, image.Image{ArtifactID: id, Build: n, Digest: string(buf)})
		if len(extra) > maxReferences {
			return errors.New("too many retained image tags")
		}
		return nil
	})
	if e != nil {
		return nil, e
	}
	return extra, retained(inv, extra)
}
func readTagIndex(input string, inv Inventory) ([]image.Image, error) {
	dir := filepath.Join(input, "tags")
	entries, e := os.ReadDir(dir)
	if errors.Is(e, os.ErrNotExist) {
		return nil, nil
	}
	if e != nil || len(entries) != 1 || !digest.MatchString(entries[0].Name()) {
		return nil, errors.New("invalid retained image index")
	}
	f, e := os.Open(filepath.Join(dir, entries[0].Name()))
	if e != nil {
		return nil, e
	}
	defer f.Close()
	raw, e := io.ReadAll(io.LimitReader(f, maxInventoryBytes+1))
	if e != nil || len(raw) > maxInventoryBytes {
		return nil, errors.New("invalid retained image index")
	}
	sum := sha256.Sum256(raw)
	var refs []image.Image
	if hex.EncodeToString(sum[:]) != entries[0].Name() || json.Unmarshal(raw, &refs) != nil {
		return nil, errors.New("retained image index differs")
	}
	return refs, retained(inv, refs)
}

// Capture resolves all native repository links and verifies every reachable address before transfer.
func (v Volume) Capture(ctx context.Context, into string, inv Inventory) error {
	if err := v.Probe(); err != nil {
		return err
	}
	if v.Store == "content" {
		return content.CopyPublished(ctx, v.Root, into, inv.Files)
	}
	if err := v.checkRepositories(ctx, &inv); err != nil {
		return err
	}
	if err := os.Mkdir(into, 0700); err != nil {
		return err
	}
	from, err := os.OpenRoot(v.Root)
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := os.OpenRoot(into)
	if err != nil {
		return err
	}
	defer to.Close()
	extra, err := v.extraTags(ctx, inv)
	if err != nil {
		return err
	}
	if len(extra) > 0 {
		raw, err := json.Marshal(extra)
		if err != nil || len(raw) > maxInventoryBytes {
			return errors.New("retained image index exceeds limit")
		}
		hash := sha256.Sum256(raw)
		if err = to.Mkdir("tags", 0700); err != nil {
			return err
		}
		if err = to.WriteFile("tags/"+hex.EncodeToString(hash[:]), raw, 0600); err != nil {
			return err
		}
	}
	// A completed untagged upload or abandoned manifest revision is not part of a
	// build's digest closure. Refuse it rather than losing its only repository link.
	remaining := map[string]bool{}
	if present, e := exists(v.live()); e != nil {
		return e
	} else if present {
		if e = walkFiles(ctx, v.live(), func(name string, _ fs.FileInfo) error {
			remaining[filepath.Join(repositories, name)] = true
			return nil
		}); e != nil {
			return e
		}
	}
	for _, ref := range slices.Concat(inv.Images, extra) {
		if err = image.ProjectRetainedImage(ctx, from, to, ref, func(name string) { delete(remaining, name) }); err != nil {
			return err
		}
	}
	if len(remaining) != 0 {
		return errors.New("hosted repository contains objects outside retained build tags")
	}
	return nil
}

func (v Volume) Inspect(ctx context.Context) (any, error) {
	if err := v.Probe(); err != nil {
		return nil, err
	}
	if v.Store == "images" {
		if err := v.checkRepositories(ctx, nil); err != nil {
			return nil, err
		}
	}
	return inspectTree(ctx, v.live())
}

func syncDir(p string) error {
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

// mkdirs persists each newly created directory entry before a prepared vote or commit can escape.
func mkdirs(p string) error {
	s, err := os.Lstat(p)
	if err == nil {
		if !s.IsDir() {
			return errors.New("unexpected storage path")
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	parent := filepath.Dir(p)
	if err = mkdirs(parent); err != nil {
		return err
	}
	if err = os.Mkdir(p, 0700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return syncDir(parent)
}
func syncTree(ctx context.Context, p string) error {
	return filepath.WalkDir(p, func(name string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if err = ctx.Err(); err != nil {
			return err
		}
		if d.IsDir() {
			return syncDir(name)
		}
		return nil
	})
}
func exists(p string) (bool, error) {
	_, err := os.Lstat(p)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}

func (v Volume) build(ctx context.Context, input, stage string, inv Inventory) error {
	if v.Store == "content" {
		if err := content.Copy(ctx, input, stage, inv.Files); err != nil {
			return err
		}
		return mkdirs(filepath.Join(stage, "content"))
	}
	if err := mkdirs(filepath.Join(stage, repositories)); err != nil {
		return err
	}
	from, err := os.OpenRoot(input)
	if err != nil {
		return err
	}
	defer from.Close()
	to, err := os.OpenRoot(stage)
	if err != nil {
		return err
	}
	defer to.Close()
	extra, err := readTagIndex(input, inv)
	if err != nil {
		return err
	}
	for _, ref := range slices.Concat(inv.Images, extra) {
		if err = image.RestoreImage(ctx, from, to, ref); err != nil {
			return err
		}
	}
	// Refuse unclaimed image blobs. They must belong to a verified catalog closure.
	return walkFiles(ctx, input, func(name string, info fs.FileInfo) error {
		if filepath.Dir(name) == "tags" {
			return nil
		}
		if _, err := blobHash("images", name); err != nil {
			return err
		}
		s, err := to.Stat(filepath.Join(distribution, name))
		if err != nil || s.Size() != info.Size() {
			return errors.New("image blob outside saved build closure")
		}
		return nil
	})
}

func (v Volume) Validate(ctx context.Context, input string, inv Inventory) error {
	tmp, err := os.MkdirTemp(v.Scratch, "check-")
	if err != nil {
		return err
	}
	defer volume.RemoveStage(tmp)
	return v.build(ctx, input, filepath.Join(tmp, "candidate"), inv)
}

func (v Volume) arena(id string) (string, error) {
	if !transaction.MatchString(id) {
		return "", errors.New("invalid hosted activation ID")
	}
	return filepath.Join(v.Root, ".everything-backup", id), nil
}

// Stage writes the next generation locally and leaves the previous generation visible.
func (v Volume) Stage(ctx context.Context, id, input string, inv Inventory) error {
	arena, err := v.arena(id)
	if err != nil {
		return err
	}
	base := filepath.Dir(arena)
	if err = mkdirs(base); err != nil {
		return err
	}
	entries, err := os.ReadDir(base)
	if err != nil {
		return err
	}
	if len(entries) != 0 {
		return errors.New("hosted restore already awaiting a decision")
	}
	if err = mkdirs(arena); err != nil {
		return err
	}
	next := filepath.Join(arena, "next")
	if err = v.build(ctx, input, next, inv); err != nil {
		return err
	}
	if err = syncTree(ctx, next); err != nil {
		return err
	}
	if v.Store == "images" {
		if err = v.installBlobs(ctx, next, false); err != nil {
			return err
		}
	}
	// An absent live directory is normal on a never-used installation.
	live, err := exists(v.live())
	if err != nil {
		return err
	}
	marker := "new-site"
	if live {
		marker = "previous"
	}
	if err = mkdirs(filepath.Join(arena, marker)); err != nil {
		return err
	}
	return mkdirs(filepath.Join(arena, "prepared"))
}

// Immutable blobs are merged without replacing global data or touching other repositories.
// Linking and checking an existing digest are idempotent across a crash or an independent Fleet push.
func (v Volume) installBlobs(ctx context.Context, candidate string, install bool) error {
	base := filepath.Join(candidate, distribution, "blobs")
	ok, err := exists(base)
	if err != nil || !ok {
		return err
	}
	return walkFiles(ctx, base, func(rel string, s fs.FileInfo) error {
		name := filepath.Join("blobs", rel)
		hash, err := blobHash("images", name)
		if err != nil {
			return err
		}
		target := filepath.Join(v.Root, distribution, name)
		if install {
			if err = mkdirs(filepath.Dir(target)); err != nil {
				return err
			}
			if err = os.Link(filepath.Join(base, rel), target); err == nil {
				return syncDir(filepath.Dir(target))
			}
			if !errors.Is(err, os.ErrExist) {
				return err
			}
		}
		st, err := os.Lstat(target)
		if errors.Is(err, os.ErrNotExist) && !install {
			return nil
		}
		if err != nil || !st.Mode().IsRegular() || st.Size() != s.Size() {
			return errors.New("incompatible registry blob at target")
		}
		f, err := os.Open(target)
		if err != nil {
			return err
		}
		sum := sha256.New()
		_, err = io.Copy(sum, checked{ctx, f})
		if err = errors.Join(err, f.Close()); err != nil {
			return err
		}
		if hex.EncodeToString(sum.Sum(nil)) != hash {
			return errors.New("stored registry blob checksum mismatch")
		}
		return nil
	})
}

// Resolve replays an intent using same-volume renames. During cleanup an explicit durable done
// marker outside the arena keeps a partially removed old tree from being mistaken for a new vote.
func (v Volume) Resolve(ctx context.Context, id string, commit bool) error {
	arena, err := v.arena(id)
	if err != nil {
		return err
	}
	base := filepath.Dir(arena)
	trash := arena + ".finished"
	if ok, err := exists(trash); err != nil {
		return err
	} else if ok {
		if err = volume.RemoveStage(trash); err != nil {
			return err
		}
		return syncDir(base)
	}
	if ok, err := exists(arena); err != nil || !ok {
		return err
	}
	next := filepath.Join(arena, "next")
	old := filepath.Join(arena, "old")
	live := v.live()
	if commit {
		if ok, err := exists(filepath.Join(arena, "prepared")); err != nil || !ok {
			return errors.New("hosted activation was not prepared")
		}
		if v.Store == "images" {
			if err = v.installBlobs(ctx, next, true); err != nil {
				return err
			}
		}
		part := "content"
		if v.Store == "images" {
			part = repositories
		}
		candidate := filepath.Join(next, part)
		if err = mkdirs(filepath.Dir(live)); err != nil {
			return err
		}
		previous, err := exists(filepath.Join(arena, "previous"))
		if err != nil {
			return err
		}
		saved, err := exists(old)
		if err != nil {
			return err
		}
		if previous && !saved {
			if err = os.Rename(live, old); err != nil {
				return err
			}
		}
		if err = syncDir(arena); err != nil {
			return err
		}
		if err = syncDir(filepath.Dir(live)); err != nil {
			return err
		}
		remaining, err := exists(candidate)
		if err != nil {
			return err
		}
		visible, err := exists(live)
		if err != nil {
			return err
		}
		if remaining == visible {
			return fmt.Errorf("inconsistent %s activation", v.Store)
		}
		if remaining {
			if err = os.Rename(candidate, live); err != nil {
				return err
			}
		}
		if err = syncDir(filepath.Dir(candidate)); err != nil {
			return err
		}
		if err = syncDir(filepath.Dir(live)); err != nil {
			return err
		}
	} else if ok, err := exists(old); err != nil || ok {
		return errors.New("cannot discard a decided hosted activation")
	}
	if err = os.Rename(arena, trash); err != nil {
		return err
	}
	if err = syncDir(base); err != nil {
		return err
	}
	if err = volume.RemoveStage(trash); err != nil {
		return err
	}
	return syncDir(base)
}
