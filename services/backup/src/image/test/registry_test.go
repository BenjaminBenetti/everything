package image_test

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	image "everything/backup/src/image/adapter"
	"fmt"
	"os"
	"path/filepath"
	"testing"
)

func put(t *testing.T, root, name string, b []byte) {
	t.Helper()
	p := filepath.Join(root, name)
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0600); err != nil {
		t.Fatal(err)
	}
}
func handle(t *testing.T, p string) *os.Root {
	r, e := os.OpenRoot(p)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(func() { r.Close() })
	return r
}

func TestMultiarchAndOldRelease(t *testing.T) {
	// Source projection has real OCI descriptors. First materialize a Distribution registry, then
	// capture only the two saved releases and restore them to a separate registry filesystem.
	projection := t.TempDir()
	blob := func(b []byte) map[string]any {
		h := fmt.Sprintf("%x", sha256.Sum256(b))
		put(t, projection, "blobs/sha256/"+h[:2]+"/"+h+"/data", b)
		return map[string]any{"digest": "sha256:" + h, "size": len(b)}
	}
	jsonBlob := func(v any) map[string]any {
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return blob(b)
	}
	config := blob([]byte(`{"architecture":"arm64","os":"linux"}`))
	layer := blob([]byte("fixture old compressed layer bytes"))
	imageManifest := func(l map[string]any) map[string]any {
		return jsonBlob(map[string]any{"schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json", "config": config, "layers": []any{l}})
	}
	old := imageManifest(layer)
	newer := imageManifest(blob([]byte("fixture next release layer")))
	index := jsonBlob(map[string]any{"schemaVersion": 2, "mediaType": "application/vnd.oci.image.index.v1+json", "manifests": []any{old, newer}})
	id := "5c423b7e-40eb-4c4d-b0a6-690cda452cd9"
	refs := []image.Image{{ArtifactID: id, Build: 1, Digest: old["digest"].(string)}, {ArtifactID: id, Build: 2, Digest: index["digest"].(string)}}
	registry, copy, dest := t.TempDir(), t.TempDir(), t.TempDir()
	p, r, c, d := handle(t, projection), handle(t, registry), handle(t, copy), handle(t, dest)
	for _, ref := range refs {
		if err := image.RestoreImage(t.Context(), p, r, ref); err != nil {
			t.Fatal(err)
		}
	}
	put(t, registry, "docker/registry/v2/repositories/fleet/unrelated/sentinel", []byte("worker image"))
	for _, ref := range refs {
		if err := image.ProjectImage(t.Context(), r, c, ref); err != nil {
			t.Fatal(err)
		}
		if err := image.RestoreImage(t.Context(), c, d, ref); err != nil {
			t.Fatal(err)
		}
	}
	h := layer["digest"].(string)[7:]
	layerPath := "docker/registry/v2/blobs/sha256/" + h[:2] + "/" + h + "/data"
	got, err := os.ReadFile(filepath.Join(dest, layerPath))
	if err != nil || !bytes.Equal(got, []byte("fixture old compressed layer bytes")) {
		t.Fatal("missing old release layer")
	}
	if _, err = os.Stat(filepath.Join(dest, "docker/registry/v2/repositories/fleet")); !os.IsNotExist(err) {
		t.Fatal("unrelated repository transferred")
	}
	put(t, registry, layerPath, []byte("damaged fixture data"))
	if image.ProjectImage(t.Context(), r, handle(t, t.TempDir()), refs[0]) == nil {
		t.Fatal("damaged layer accepted")
	}
}
