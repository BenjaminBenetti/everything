// Package adapter projects only the OCI content reachable from an app's saved builds and releases.
package adapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"everything/backup/src/volume/model"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strings"
	"syscall"
)

var digestPattern = regexp.MustCompile("^sha256:[a-f0-9]{64}$")
var idPattern = regexp.MustCompile("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")

const distribution = "docker/registry/v2"
const maxManifest = 8 << 20
const maxDescriptors = 100_000

// Image identifies an app build using the UUID, number and digest stored by the artifact service.
type Image struct {
	ArtifactID string
	Build      int
	Digest     string
}
type descriptor struct {
	Digest string   `json:"digest"`
	Media  string   `json:"mediaType"`
	Size   int64    `json:"size"`
	URLs   []string `json:"urls"`
}
type manifest struct {
	Version   int          `json:"schemaVersion"`
	Media     string       `json:"mediaType"`
	Config    *descriptor  `json:"config"`
	Layers    []descriptor `json:"layers"`
	Manifests []descriptor `json:"manifests"`
	Subject   *descriptor  `json:"subject"`
	Artifact  string       `json:"artifactType"`
}
type object struct {
	digest   string
	manifest bool
	size     int64
}

func children(data []byte) ([]object, error) {
	var m manifest
	if json.Unmarshal(data, &m) != nil || m.Version != 2 || m.Subject != nil || m.Artifact != "" {
		return nil, errors.New("unsupported OCI manifest")
	}
	var out []object
	isIndex := false
	switch m.Media {
	case "application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json":
		if m.Manifests == nil || m.Config != nil || m.Layers != nil {
			return nil, errors.New("incomplete image index")
		}
		isIndex = true
	case "application/vnd.oci.image.manifest.v1+json", "application/vnd.docker.distribution.manifest.v2+json":
		if m.Config == nil || m.Layers == nil || m.Manifests != nil {
			return nil, errors.New("incomplete image manifest")
		}
	default:
		return nil, errors.New("unsupported OCI media type")
	}
	items := m.Manifests
	if !isIndex {
		items = append([]descriptor{*m.Config}, m.Layers...)
	}
	if len(items) > maxDescriptors {
		return nil, errors.New("too many image descriptors")
	}
	for _, d := range items {
		if !digestPattern.MatchString(d.Digest) || d.Size < 0 || len(d.URLs) != 0 {
			return nil, errors.New("external or invalid image content")
		}
		out = append(out, object{d.Digest, isIndex, d.Size})
	}
	return out, nil
}

func repoFor(i Image) (string, error) {
	if !idPattern.MatchString(i.ArtifactID) || i.Build < 1 || !digestPattern.MatchString(i.Digest) {
		return "", errors.New("invalid stored app image reference")
	}
	return path.Join(distribution, "repositories", "artifacts", strings.ReplaceAll(i.ArtifactID, "-", "")), nil
}

func blob(root, hash string) string {
	return path.Join(root, "blobs", "sha256", hash[:2], hash, "data")
}
func linkFor(repo string, o object) string {
	hash := strings.TrimPrefix(o.digest, "sha256:")
	if o.manifest {
		return path.Join(repo, "_manifests", "revisions", "sha256", hash, "link")
	}
	return path.Join(repo, "_layers", "sha256", hash, "link")
}

// Open only ordinary native components. A repository link or blob must never redirect the
// reader into a different namespace on the registry volume.
func regular(root *os.Root, name string) (*os.File, error) {
	for parent := path.Dir(name); parent != "."; parent = path.Dir(parent) {
		st, err := root.Lstat(parent)
		if err != nil || !st.IsDir() {
			return nil, errors.New("invalid registry directory")
		}
	}
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		f.Close()
		return nil, errors.New("invalid registry file")
	}
	return f, nil
}

func link(root *os.Root, name, digest string, create bool) error {
	if create {
		if err := root.MkdirAll(path.Dir(name), 0700); err != nil {
			return err
		}
		f, err := root.OpenFile(name, os.O_WRONLY|os.O_EXCL|os.O_CREATE, 0600)
		if err == nil {
			_, err = io.WriteString(f, digest)
			return errors.Join(err, f.Sync(), f.Close())
		}
		if !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	f, err := regular(root, name)
	if err != nil {
		return err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 73))
	if err != nil || string(data) != digest {
		return errors.New("image is missing its repository link")
	}
	return nil
}

type ctxReader struct {
	context.Context
	io.Reader
}

func (r ctxReader) Read(b []byte) (int, error) {
	if err := r.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(b)
}

// ProjectImage copies a digest closure from a frozen Distribution filesystem into a private
// archive projection. RestoreImage materializes it in a new private destination registry tree.
func ProjectImage(ctx context.Context, registry, projection *os.Root, i Image) error {
	return transfer(ctx, registry, projection, i, false, nil)
}
func RestoreImage(ctx context.Context, projection, staging *os.Root, i Image) error {
	return transfer(ctx, projection, staging, i, true, nil)
}

// ProjectRetainedImage reports every verified native repository link. The release owner accounts
// for the whole hosted namespace before claiming that a portable capture is complete.
func ProjectRetainedImage(ctx context.Context, source, target *os.Root, i Image, verified func(string)) error {
	return transfer(ctx, source, target, i, false, verified)
}
func transfer(ctx context.Context, source, target *os.Root, i Image, restore bool, verified func(string)) error {
	repo, err := repoFor(i)
	if err != nil {
		return err
	}
	registry := source
	sourcePrefix, targetPrefix := distribution, "."
	if restore {
		registry = target
		sourcePrefix, targetPrefix = targetPrefix, sourcePrefix
	}
	tag := path.Join(repo, "_manifests", "tags", fmt.Sprintf("build-%d", i.Build))
	verifyLink := func(name, digest string) error {
		if e := link(registry, name, digest, restore); e != nil {
			return e
		}
		if verified != nil {
			verified(name)
		}
		return nil
	}
	pending := []object{{i.Digest, true, -1}}
	seen := map[object]bool{}
	for len(pending) > 0 {
		if err := ctx.Err(); err != nil {
			return err
		}
		o := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if seen[o] {
			continue
		}
		seen[o] = true
		if len(seen)+len(pending) > maxDescriptors {
			return errors.New("image closure exceeds supported limits")
		}
		if err = verifyLink(linkFor(repo, o), o.digest); err != nil {
			return err
		}
		hash := o.digest[7:]
		children, err := copyBlob(ctx, source, target, blob(sourcePrefix, hash), blob(targetPrefix, hash), o)
		if err != nil {
			return err
		}
		pending = append(pending, children...)
	}
	if err = verifyLink(path.Join(tag, "current/link"), i.Digest); err != nil {
		return err
	}
	return verifyLink(path.Join(tag, "index/sha256", i.Digest[7:], "link"), i.Digest)
}

func copyBlob(ctx context.Context, source, target *os.Root, from, to string, o object) ([]object, error) {
	f, err := regular(source, from)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || (info.Size() > model.MaxContentBytes) || (o.size >= 0 && info.Size() != o.size) || (o.manifest && info.Size() > maxManifest) {
		return nil, errors.New("image blob size mismatch")
	}
	if err = target.MkdirAll(path.Dir(to), 0700); err != nil {
		return nil, err
	}
	sink, err := target.OpenFile(to, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	digest := sha256.New()
	var document bytes.Buffer
	var writers = []io.Writer{digest}
	if sink != nil {
		writers = append(writers, sink)
	}
	if o.manifest {
		writers = append(writers, &document)
	}
	n, err := io.Copy(io.MultiWriter(writers...), ctxReader{ctx, f})
	if sink != nil {
		err = errors.Join(err, sink.Sync(), sink.Close())
	}
	if err != nil || n != info.Size() || hex.EncodeToString(digest.Sum(nil)) != o.digest[7:] {
		return nil, errors.New("image content checksum mismatch")
	}
	if sink == nil {
		// Multiple old releases can share layers. Validate a preexisting staging object too.
		prior, err := regular(target, to)
		if err != nil {
			return nil, err
		}
		digest.Reset()
		_, err = io.Copy(digest, ctxReader{ctx, prior})
		err = errors.Join(err, prior.Close())
		if err != nil || hex.EncodeToString(digest.Sum(nil)) != o.digest[7:] {
			return nil, errors.New("staged image checksum mismatch")
		}
	}
	if o.manifest {
		return children(document.Bytes())
	}
	return nil, nil
}
