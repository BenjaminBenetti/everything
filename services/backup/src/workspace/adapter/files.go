// Package adapter matches frozen workspace and app disk trees to persisted domain IDs.
package adapter

import (
	"context"
	"errors"
	volume "everything/backup/src/volume/adapter"
	"os"
	"path"
	"regexp"
)

const partialUploads = ".attachment-uploads"

var uuid = regexp.MustCompile("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")

// Copy requires every saved teammate and the shared directory. Only the two known host relay
// directories are omitted. Unknown top-level content must be classified before capture.
func Copy(ctx context.Context, source, target string, teammates []string) error {
	expected := map[string]bool{"shared": false}
	for _, id := range teammates {
		if _, ok := expected[id]; ok || !uuid.MatchString(id) {
			return errors.New("invalid teammate inventory")
		}
		expected[id] = false
	}
	err := volume.CopyFrozen(ctx, source, target, func(name string, entry os.DirEntry) (bool, error) {
		if path.Dir(name) != "." {
			return true, nil
		}
		if name == ".fleet-client" || name == ".ssh-agent" || name == partialUploads {
			return false, nil
		}
		if _, ok := expected[name]; !ok || !entry.IsDir() {
			return false, errors.New("workspace inventory needs review")
		}
		expected[name] = true
		return true, nil
	})
	if err != nil {
		return err
	}
	for _, found := range expected {
		if !found {
			return errors.Join(errors.New("a saved workspace directory is missing"), volume.RemoveStage(target))
		}
	}
	return nil
}
