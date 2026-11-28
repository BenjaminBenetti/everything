package hosted_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"everything/backup/src/archive/codec"
	hosted "everything/backup/src/hosted/adapter"
	image "everything/backup/src/image/adapter"
)

const app = "90000000-0000-4000-a000-000000000001"
const tx = "00112233445566778899aabbccddeeff"

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
func put(t *testing.T, root, rel string, b []byte) {
	t.Helper()
	p := filepath.Join(root, rel)
	must(t, os.MkdirAll(filepath.Dir(p), 0700))
	must(t, os.WriteFile(p, b, 0600))
}
func records(t *testing.T, dir, name string, list ...any) {
	t.Helper()
	var buf bytes.Buffer
	for _, r := range list {
		data, err := json.Marshal(r)
		must(t, err)
		must(t, binary.Write(&buf, binary.BigEndian, uint32(len(data))))
		buf.Write(data)
	}
	put(t, dir, name+".rows", buf.Bytes())
}

type desc struct {
	Digest string `json:"digest"`
	Size   int    `json:"size"`
}

func blob(t *testing.T, root string, data []byte) desc {
	sum := fmt.Sprintf("%x", sha256.Sum256(data))
	put(t, root, "blobs/sha256/"+sum[:2]+"/"+sum+"/data", data)
	return desc{"sha256:" + sum, len(data)}
}
func hash(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }
func newRegistry(t *testing.T, root string) []image.Image {
	t.Helper()
	p := t.TempDir()
	cfg := blob(t, p, []byte(`{"os":"linux","architecture":"amd64"}`))
	var refs []image.Image
	r, err := os.OpenRoot(root)
	must(t, err)
	defer r.Close()
	b, err := os.OpenRoot(p)
	must(t, err)
	defer b.Close()
	for i, txt := range []string{"historical compressed layer", "deployed compressed layer"} {
		layer := blob(t, p, []byte(txt))
		data, err := json.Marshal(map[string]any{"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json", "config": cfg, "layers": []desc{layer}})
		must(t, err)
		ref := image.Image{ArtifactID: app, Build: i + 1, Digest: blob(t, p, data).Digest}
		refs = append(refs, ref)
		must(t, image.RestoreImage(t.Context(), b, r, ref))
	}
	return refs
}
func bytesAt(t *testing.T, dir, name string) []byte {
	t.Helper()
	b, e := os.ReadFile(filepath.Join(dir, name))
	must(t, e)
	return b
}
func peer(t *testing.T, store, root, jobs string) (hosted.Peer, func()) {
	t.Helper()
	token := fmt.Sprintf("%x", sha256.Sum256([]byte(root)))
	server := httptest.NewServer(hosted.Endpoint(hosted.Volume{Store: store, Root: root, Scratch: t.TempDir()}, token))
	return hosted.Peer{Store: store, Jobs: jobs, URL: server.URL, Token: token, Client: server.Client()}, server.Close
}
func apply(t *testing.T, p hosted.Peer, verb, job string) any {
	t.Helper()
	out, err := p.Apply(t.Context(), verb, hosted.Operation{ID: tx, Job: job})
	must(t, err)
	return out
}

func TestSameArchiveAcrossHostedVolumes(t *testing.T) {
	jobs := t.TempDir()
	projection := filepath.Join(jobs, "job-1", "projection")
	for _, s := range []string{"everything", "workspaces", "artifacts", "app-disks", "app-databases", "credentials", "realm", "fleet-definitions", "telemetry"} {
		must(t, os.MkdirAll(filepath.Join(projection, s), 0700))
	}
	data := []byte("static published bytes")
	h := hash(data)
	source := t.TempDir()
	reg := t.TempDir()
	rel := "content/" + h[:2] + "/" + h
	put(t, source, rel, data)
	orphan := []byte("completed upload awaiting publish")
	oh := hash(orphan)
	or := "content/" + oh[:2] + "/" + oh
	put(t, source, or, orphan)
	refs := newRegistry(t, reg)
	files := []any{map[string]any{"path": "index.html", "size": len(data), "sha256": h}}
	tables := filepath.Join(projection, "artifacts")
	records(t, tables, "artifacts", map[string]any{"id": app, "kind": "dynamic"})
	records(t, tables, "artifact_revisions", map[string]any{"artifact_id": app, "files": files})
	records(t, tables, "artifact_builds", map[string]any{"artifact_id": app, "number": 1, "status": "succeeded", "image_digest": refs[0].Digest, "files": files}, map[string]any{"artifact_id": app, "number": 2, "status": "succeeded", "image_digest": refs[1].Digest, "files": files})
	records(t, tables, "artifact_deployments", map[string]any{"artifact_id": app, "build": 2, "image_digest": refs[1].Digest})
	for store, root := range map[string]string{"content": source, "images": reg} {
		p, close := peer(t, store, root, jobs)
		apply(t, p, "capture", "job-1")
		p.Token = "unrelated fixture credential"
		if _, err := p.Apply(t.Context(), "probe", hosted.Operation{}); err == nil {
			t.Fatal("accepted another peer")
		}
		close()
	}
	var key [32]byte
	_, err := rand.Read(key[:])
	must(t, err)
	encoded := base64.RawURLEncoding.EncodeToString(key[:])
	var file bytes.Buffer
	_, err = codec.Export(t.Context(), projection, &file, encoded)
	must(t, err)
	saved := file.Bytes()
	if bytes.Contains(saved, data) {
		t.Fatal("plain content escaped archive")
	}
	for _, site := range []string{"same", "different"} {
		t.Run(site, func(t *testing.T) {
			target, registry := source, reg
			if site == "different" {
				target = t.TempDir()
				registry = t.TempDir()
			}
			destJobs := t.TempDir()
			j := "job-2"
			d := filepath.Join(destJobs, j)
			must(t, os.Mkdir(d, 0700))
			_, err := codec.Extract(t.Context(), bytes.NewReader(saved), filepath.Join(d, "projection"), encoded)
			must(t, err)
			stale := []byte("new target content")
			sh := hash(stale)
			staleRel := "content/" + sh[:2] + "/" + sh
			put(t, target, staleRel, stale)
			fleet := "docker/registry/v2/repositories/fleet/worker/sentinel"
			put(t, registry, fleet, []byte("local-only"))
			for store, root := range map[string]string{"content": target, "images": registry} {
				p, close := peer(t, store, root, destJobs)
				defer close()
				before := fmt.Sprint(apply(t, p, "inspect", j))
				apply(t, p, "validate", j)
				apply(t, p, "stage", j)
				apply(t, p, "abort", j)
				if got := fmt.Sprint(apply(t, p, "inspect", j)); before != got {
					t.Fatal("aborted stage changed prior generation")
				}
				apply(t, p, "stage", j)
				// Simulate an owner restart immediately after it saved the old live directory.
				if store == "content" {
					must(t, os.Rename(filepath.Join(root, "content"), filepath.Join(root, ".everything-backup", tx, "old")))
				}
				apply(t, p, "commit", j)
				apply(t, p, "commit", j)
			}
			if !bytes.Equal(bytesAt(t, target, rel), data) || !bytes.Equal(bytesAt(t, target, or), orphan) {
				t.Fatal("published content differs")
			}
			if _, err = os.Stat(filepath.Join(target, staleRel)); !os.IsNotExist(err) {
				t.Fatal("stale target content still present")
			}
			if string(bytesAt(t, registry, fleet)) != "local-only" {
				t.Fatal("unrelated repository changed")
			}
			r, err := os.OpenRoot(registry)
			must(t, err)
			defer r.Close()
			verify := t.TempDir()
			v, err := os.OpenRoot(verify)
			must(t, err)
			defer v.Close()
			for _, ref := range refs {
				must(t, image.ProjectImage(context.Background(), r, v, ref))
			}
			layer := []byte("historical compressed layer")
			lh := hash(layer)
			if !bytes.Equal(bytesAt(t, verify, "blobs/sha256/"+lh[:2]+"/"+lh+"/data"), layer) {
				t.Fatal("historical layer differs")
			}
		})
	}
	t.Logf("identical archive SHA-256 %x, %d bytes, two runnable build closures and two completed content blobs", sha256.Sum256(saved), len(saved))
}

func TestCaptureRejectsUnreferencedHostedRevision(t *testing.T) {
	root := t.TempDir()
	refs := newRegistry(t, root)
	digest := strings.Repeat("a", 64)
	put(t, root, "docker/registry/v2/repositories/artifacts/"+strings.ReplaceAll(app, "-", "")+"/_manifests/revisions/sha256/"+digest+"/link", []byte("sha256:"+digest))
	v := hosted.Volume{Store: "images", Root: root, Scratch: t.TempDir()}
	if e := v.Capture(t.Context(), filepath.Join(t.TempDir(), "data"), hosted.Inventory{Images: refs}); e == nil {
		t.Fatal("unreferenced hosted manifest silently omitted")
	}
}

func TestRejectsInconsistentClosureBeforeActivation(t *testing.T) {
	root := t.TempDir()
	scratch := t.TempDir()
	refs := newRegistry(t, root)
	v := hosted.Volume{Store: "images", Root: root, Scratch: scratch}
	dir := filepath.Join(t.TempDir(), "objects")
	must(t, v.Capture(t.Context(), dir, hosted.Inventory{Images: refs}))
	blob(t, dir, []byte("unclaimed bytes"))
	if err := v.Validate(t.Context(), dir, hosted.Inventory{Images: refs}); err == nil {
		t.Fatal("accepted unclaimed image bytes")
	}
	tamper := strings.TrimPrefix(refs[0].Digest, "sha256:")
	put(t, root, "docker/registry/v2/blobs/sha256/"+tamper[:2]+"/"+tamper+"/data", []byte("changed manifest"))
	if v.Capture(t.Context(), filepath.Join(t.TempDir(), "copy"), hosted.Inventory{Images: refs}) == nil {
		t.Fatal("accepted corrupted stored manifest")
	}
}
