// Package adapter connects the artifact catalog to the release's hosted content and image volumes.
package adapter

import (
	"context"
	"errors"
	"path/filepath"
	"regexp"
	"slices"

	catalog "everything/backup/src/catalog/adapter"
	content "everything/backup/src/content/adapter"
	image "everything/backup/src/image/adapter"
)

var digest = regexp.MustCompile("^[0-9a-f]{64}$")
var uuid = regexp.MustCompile("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
var transaction = regexp.MustCompile("^[0-9a-f]{32}$")
var job = regexp.MustCompile("^job-[0-9]+$")

// Inventory contains only fixed-shape references. The peer never receives SQL, paths or URLs.
type Inventory struct {
	Apps   []string            `json:"apps,omitempty"`
	Files  []content.Reference `json:"files,omitempty"`
	Images []image.Image       `json:"images,omitempty"`
}

const maxReferences = 100000
const maxInventoryBytes = 16 << 20

type row struct {
	Artifact string              `json:"artifact_id"`
	Number   int                 `json:"number"`
	Build    int                 `json:"build"`
	Status   string              `json:"status"`
	Digest   *string             `json:"image_digest"`
	Files    []content.Reference `json:"files"`
}

// ReadInventory covers all saved revisions, successful historical builds and deployed releases.
func ReadInventory(ctx context.Context, dir, store string) (out Inventory, err error) {
	tables := []string{"artifact_builds"}
	switch store {
	case "content":
		tables = append(tables, "artifact_revisions")
	case "images":
		err = catalog.Read(ctx, filepath.Join(dir, "artifacts.rows"), func(r struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		}) error {
			if !uuid.MatchString(r.ID) {
				return errors.New("invalid application identity")
			}
			if r.Kind == "dynamic" {
				out.Apps = append(out.Apps, r.ID)
				if len(out.Apps) > maxReferences {
					return errors.New("too many application repositories")
				}
			}
			return nil
		})
		if err != nil {
			return out, err
		}
		tables = append(tables, "artifact_deployments")
	default:
		return out, errors.New("unknown hosted store")
	}
	files := map[string]int64{}
	type tag struct {
		app   string
		build int
	}
	images := map[tag]string{}
	for _, table := range tables {
		err = catalog.Read(ctx, filepath.Join(dir, table+".rows"), func(r row) error {
			if !uuid.MatchString(r.Artifact) {
				return errors.New("invalid catalog app")
			}
			if store == "content" {
				if r.Files == nil {
					return errors.New("missing revision file inventory")
				}
				for _, f := range r.Files {
					if !digest.MatchString(f.SHA256) || f.Size < 0 {
						return errors.New("invalid content address")
					}
					if old, ok := files[f.SHA256]; ok && old != f.Size {
						return errors.New("inconsistent content size")
					}
					files[f.SHA256] = f.Size
					if len(files) > maxReferences {
						return errors.New("hosted content reference limit exceeded")
					}
				}
			} else {
				if r.Digest == nil {
					if table == "artifact_deployments" || r.Status == "succeeded" {
						return errors.New("missing published image digest")
					}
					return nil
				}
				build := r.Number
				if table == "artifact_deployments" {
					build = r.Build
				}
				if build < 1 || len(*r.Digest) != 71 || (*r.Digest)[:7] != "sha256:" || !digest.MatchString((*r.Digest)[7:]) {
					return errors.New("invalid saved image reference")
				}
				tag := tag{r.Artifact, build}
				if old, ok := images[tag]; ok && old != *r.Digest {
					return errors.New("one build points to conflicting images")
				}
				images[tag] = *r.Digest
				if len(images) > maxReferences {
					return errors.New("hosted build reference limit exceeded")
				}
			}
			return nil
		})
		if err != nil {
			return out, err
		}
	}
	for sha, size := range files {
		out.Files = append(out.Files, content.Reference{SHA256: sha, Size: size})
	}
	for t, d := range images {
		out.Images = append(out.Images, image.Image{ArtifactID: t.app, Build: t.build, Digest: d})
	}
	slices.SortFunc(out.Files, func(a, b content.Reference) int { return compare(a.SHA256, b.SHA256) })
	slices.SortFunc(out.Images, func(a, b image.Image) int {
		if a.ArtifactID != b.ArtifactID {
			return compare(a.ArtifactID, b.ArtifactID)
		}
		return a.Build - b.Build
	})
	return out, nil
}

func compare(a, b string) int {
	if a < b {
		return -1
	}
	if a > b {
		return 1
	}
	return 0
}
