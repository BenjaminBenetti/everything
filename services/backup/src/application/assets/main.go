// backup-assets is a local-only command for deployment storage adapters working with isolated
// snapshots. Workspace commands create a new tree. Image commands populate a private staged tree.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"time"

	content "everything/backup/src/content/adapter"
	image "everything/backup/src/image/adapter"
	volume "everything/backup/src/volume/adapter"
	workspace "everything/backup/src/workspace/adapter"
)

type input struct {
	References []content.Reference `json:"references"`
	Source     string              `json:"source"`
	Stage      string              `json:"stage"`
	Teammates  []string            `json:"teammates"`
	Images     []image.Image       `json:"images"`
}

func main() {
	syscall.Umask(0077)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Hour)
	defer cancel()
	if err := run(ctx); err != nil {
		os.Stderr.WriteString("The frozen storage inventory requires review.\n")
		os.Exit(1)
	}
}
func run(ctx context.Context) error {
	var in input
	inputLimit := io.LimitedReader{R: os.Stdin, N: (4 << 20) + 1}
	r := json.NewDecoder(&inputLimit)
	r.DisallowUnknownFields()
	if len(os.Args) != 2 || r.Decode(&in) != nil || r.Decode(new(any)) != io.EOF || inputLimit.N == 0 || !filepath.IsAbs(in.Source) || !filepath.IsAbs(in.Stage) {
		return errors.New("invalid local operation")
	}
	srcPath, err := filepath.EvalSymlinks(in.Source)
	if err != nil {
		return err
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(in.Stage))
	if err != nil {
		return err
	}
	destination := filepath.Join(parent, filepath.Base(in.Stage))
	rel, err := filepath.Rel(srcPath, destination)
	if err != nil || rel == "." || filepath.IsLocal(rel) {
		return errors.New("stage overlaps source")
	}
	switch os.Args[1] {
	case "content":
		return content.Copy(ctx, srcPath, destination, in.References)
	case "app-disk":
		return volume.CopyFrozen(ctx, srcPath, destination, func(string, os.DirEntry) (bool, error) { return true, nil })
	case "workspaces":
		return workspace.Copy(ctx, srcPath, destination, in.Teammates)
	case "capture-images", "stage-images":
		if err := volume.ValidateMounts(srcPath); err != nil {
			return err
		}
		if err := os.Mkdir(destination, 0700); err != nil {
			return err
		}
		completed := false
		defer func() {
			if !completed {
				volume.RemoveStage(destination)
			}
		}()
		src, err := os.OpenRoot(srcPath)
		if err != nil {
			return err
		}
		defer src.Close()
		dst, err := os.OpenRoot(destination)
		if err != nil {
			return err
		}
		defer dst.Close()
		for _, ref := range in.Images {
			if os.Args[1] == "capture-images" {
				err = image.ProjectImage(ctx, src, dst, ref)
			} else {
				err = image.RestoreImage(ctx, src, dst, ref)
			}
			if err != nil {
				return err
			}
		}
		completed = true
		return nil
	default:
		return errors.New("unknown storage operation")
	}
}
