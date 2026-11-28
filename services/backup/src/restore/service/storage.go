// Package service owns the local, operator-authorized backup transaction.
package service

import (
	"context"
	"errors"
	"syscall"

	"everything/backup/src/archive/codec"
)

// ErrCommitPending means the commit decision exists and recovery must finish publishing it.
var ErrCommitPending = errors.New("backup commit awaiting acknowledgement")

// Review is issued by the destination storage owner after verifying all local bindings,
// archive data and space. Revision identifies the exact target state that will be replaced.
type Review struct {
	Revision       string                  `json:"revision,omitempty"`
	Existing       map[string]codec.Totals `json:"existing"`
	RequiredBytes  int64                   `json:"requiredBytes"`
	DiskBytes      int64                   `json:"diskBytes,omitempty"`
	AvailableBytes int64                   `json:"availableBytes"`
	Reconnect      []string                `json:"reconnect"`
}

// Storage runs with separate deployment authority. It receives local private directories chosen
// by the coordinator. Capture must quiesce local writers and produce every declared store.
// Prepare must validate and rebind in isolation. Replace must compare the reviewed revision,
// activate atomically or roll back, and recover an interrupted activation before serving traffic.
type Storage interface {
	Recover(context.Context) error
	Capture(ctx context.Context, projection, recoveryKey string) error
	Prepare(ctx context.Context, projection, recoveryKey string, inventory codec.Inventory) (Review, error)
	Replace(ctx context.Context, projection, revision, recoveryKey string) error
}

func space(path string) (int64, error) {
	var s syscall.Statfs_t
	if err := syscall.Statfs(path, &s); err != nil {
		return 0, err
	}
	return int64(s.Bavail) * s.Bsize, nil
}

func validateReview(r Review, incoming codec.Inventory) error {
	if len(r.Revision) < 1 || len(r.Revision) > 256 || r.RequiredBytes < 0 || r.AvailableBytes < r.RequiredBytes || len(r.Existing) != len(incoming.Stores) || len(r.Reconnect) > 64 {
		return errors.New("destination could not validate replacement")
	}
	for store := range incoming.Stores {
		counts, ok := r.Existing[store]
		if !ok || counts.Bytes < 0 || counts.Files < 0 || counts.Directories < 0 {
			return errors.New("destination inventory is incomplete")
		}
	}
	for _, provider := range r.Reconnect {
		// Only fixed categories from a deployment adapter may enter a status response.
		switch provider {
		case "ChatGPT", "Fleet CLI", "Identity provider":
		default:
			return errors.New("unrecognized reconnect category")
		}
	}
	return nil
}

// The browser binding is derived by the authenticated local gateway and lives only for this
// activation. An archive cannot designate a browser session to retain.
type sessionBindingKey struct{}

func SessionBinding(ctx context.Context) string {
	binding, _ := ctx.Value(sessionBindingKey{}).(string)
	return binding
}
