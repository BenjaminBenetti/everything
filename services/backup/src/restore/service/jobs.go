package service

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	volume "everything/backup/src/volume/adapter"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"everything/backup/src/archive/codec"
)

const PartBytes = 512 << 10
const reserveBytes = 64 << 20
const idleTime = 30 * time.Minute
const workTime = 2 * time.Hour

var ErrDenied = errors.New("this operation is unavailable")
var ErrState = errors.New("the backup operation has changed")
var ErrSpace = volume.ErrSpace

// Status is the only job information visible to its initiating browser session.
type Status struct {
	Store        string           `json:"store,omitempty"`
	Reason       string           `json:"reason,omitempty"`
	Phase        string           `json:"phase"`
	Received     int64            `json:"received,omitempty"`
	Size         int64            `json:"size,omitempty"`
	Inventory    *codec.Inventory `json:"inventory,omitempty"`
	Review       *Review          `json:"review,omitempty"`
	Confirmation string           `json:"confirmation,omitempty"`
}

type job struct {
	streaming       bool
	owner, dir, key string
	status          Status
	cancel          context.CancelFunc
	busy            bool
	last            time.Time
}

// Jobs serializes transfers, capture and activation for this installation only.
type Jobs struct {
	mu      sync.Mutex
	root    string
	store   Storage
	current *job
	lock    *os.File
}

// Open acquires exclusive use of an existing private staging directory. Storage recovery
// precedes removal of abandoned jobs so interrupted replacement can consult its journal.
func Open(ctx context.Context, root string, store Storage) (*Jobs, error) {
	info, err := os.Lstat(root)
	if err != nil || !info.IsDir() || info.Mode().Perm()&0077 != 0 {
		return nil, errors.New("a private staging directory is required")
	}
	lock, err := os.OpenFile(filepath.Join(root, "backup.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, ErrState
	}
	ok := false
	defer func() {
		if !ok {
			lock.Close()
		}
	}()
	if err = store.Recover(ctx); err != nil {
		return nil, err
	}
	dirs, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	for _, d := range dirs {
		if d.Name() == "backup.lock" {
			continue
		}
		if !d.IsDir() || !strings.HasPrefix(d.Name(), "job-") {
			return nil, errors.New("unrecognized staging contents")
		}
		if err = volume.RemoveStage(filepath.Join(root, d.Name())); err != nil {
			return nil, err
		}
	}
	ok = true
	return &Jobs{root: root, store: store, lock: lock}, nil
}

// Close releases the process lock after operations have finished.
func (s *Jobs) Close() error { return s.lock.Close() }

func (s *Jobs) expire() error {
	j := s.current
	if j != nil && !j.busy && !j.streaming && j.status.Phase != "recovery-required" && time.Since(j.last) > idleTime {
		return s.remove(j)
	}
	return nil
}
func (s *Jobs) Sweep() error { s.mu.Lock(); defer s.mu.Unlock(); return s.expire() }
func (s *Jobs) remove(j *job) error {
	if err := volume.RemoveStage(j.dir); err != nil {
		return err
	}
	j.key = ""
	s.current = nil
	return nil
}

// Available checks connected release owners only while idle, keeping recovery/status visible.
func (s *Jobs) Available(ctx context.Context) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.expire(); err != nil {
		return err
	}
	if s.current != nil {
		return nil
	}
	return s.checkStorage(ctx)
}
func (s *Jobs) checkStorage(ctx context.Context) error {
	if owner, ok := s.store.(interface{ Available(context.Context) error }); ok {
		return owner.Available(ctx)
	}
	return nil
}

// Start reserves one job, with bounded space for the upload. Capture runs independently of the
// browser connection. A second browser session cannot inspect or take over that reservation.
func (s *Jobs) Start(owner, key, kind string, size int64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.expire(); err != nil {
		return err
	}
	if s.current != nil {
		return ErrState
	}
	raw, err := base64.RawURLEncoding.Strict().DecodeString(key)
	if err != nil || len(raw) != 32 || len(key) != 43 || owner == "" {
		return ErrDenied
	}
	clear(raw)
	if (kind != "export" && kind != "import") || (kind == "export" && size != 0) {
		return ErrState
	}
	if kind == "import" && (size < 1 || size > codec.MaxArchiveBytes) {
		return ErrState
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	err = s.checkStorage(ctx)
	cancel()
	if err != nil {
		return err
	}
	available, err := space(s.root)
	if err != nil || available-reserveBytes < size {
		return ErrSpace
	}
	dir, err := os.MkdirTemp(s.root, "job-")
	if err != nil {
		return err
	}
	j := &job{owner: owner, dir: dir, key: key, last: time.Now(), status: Status{Phase: "upload", Size: size}}
	s.current = j
	if kind == "export" {
		s.run(j, "exporting", func(ctx context.Context) (Status, error) {
			stage := filepath.Join(j.dir, "projection")
			if err := s.store.Capture(ctx, stage, j.key); err != nil {
				return Status{}, err
			}
			f, err := os.OpenFile(filepath.Join(j.dir, "archive"), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
			if err != nil {
				return Status{}, err
			}
			inv, writeErr := codec.Export(ctx, stage, reservedWriter{file: f, dir: j.dir}, j.key)
			err = errors.Join(writeErr, f.Sync(), f.Close(), volume.RemoveStage(stage))
			return Status{Phase: "download", Inventory: &inv}, err
		})
	}
	return nil
}

type reservedWriter struct {
	file *os.File
	dir  string
}

func (w reservedWriter) Write(b []byte) (int, error) {
	if err := volume.ReserveStage(w.dir, int64(len(b))); err != nil {
		return 0, err
	}
	return w.file.Write(b)
}

func failureReason(phase string, err error) string {
	switch {
	case errors.Is(err, codec.ErrVersion):
		return "version"
	case errors.Is(err, codec.ErrIntegrity):
		return "integrity"
	case errors.Is(err, ErrSpace):
		return "space"
	case errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case phase == "restoring":
		return "activation"
	default:
		return "storage"
	}
}

func (s *Jobs) run(j *job, phase string, fn func(context.Context) (Status, error)) {
	ctx, cancel := context.WithTimeout(context.Background(), workTime)
	j.busy = true
	j.cancel = cancel
	j.status.Phase = phase
	go func() {
		defer cancel()
		result, err := fn(ctx)
		recoveryFailed := false
		if err != nil {
			// Keep the journal and candidate available until the driver has resolved activation.
			recoverCtx, stop := context.WithTimeout(context.Background(), 10*time.Minute)
			recoveryFailed = s.store.Recover(recoverCtx) != nil
			stop()
			if !recoveryFailed && errors.Is(err, ErrCommitPending) {
				err = nil
				result = Status{Phase: "restored"}
				if cleanErr := volume.RemoveStage(j.dir); cleanErr != nil {
					result.Phase = "restored-cleanup-required"
				}
			}
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		j.busy = false
		j.last = time.Now()
		if recoveryFailed {
			j.key = ""
			j.status = Status{Phase: "recovery-required"}
			return
		}
		if err != nil || j.status.Phase == "cancelling" {
			j.key = ""
			if cleanErr := volume.RemoveStage(j.dir); cleanErr != nil {
				j.status = Status{Phase: "cleanup-required"}
				return
			}
			if j.status.Phase == "cancelling" {
				s.current = nil
				return
			}
			j.status = Status{Phase: "failed", Reason: failureReason(phase, err), Store: FailureStore(err)}
			return
		}
		if result.Phase != "review" {
			j.key = ""
		}
		j.status = result
	}()
}
func (s *Jobs) owned(owner string) (*job, error) {
	j := s.current
	if j == nil || j.owner != owner {
		return nil, ErrDenied
	}
	j.last = time.Now()
	return j, nil
}

func (s *Jobs) Status(owner string) (Status, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.expire(); err != nil {
		return Status{}, err
	}
	if s.current == nil {
		return Status{Phase: "idle"}, nil
	}
	j, err := s.owned(owner)
	if err != nil {
		return Status{}, err
	}
	status := j.status
	if status.Review != nil {
		public := *status.Review
		public.Revision = ""
		status.Review = &public
	}
	return status, nil
}

// Part uses exact offsets, so a repeated or out-of-order request cannot append duplicate bytes.
func (s *Jobs) Part(owner string, offset int64, b []byte) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.owned(owner)
	if err != nil {
		return err
	}
	if j.status.Phase != "upload" || offset != j.status.Received || len(b) == 0 || len(b) > PartBytes || offset+int64(len(b)) > j.status.Size {
		return ErrState
	}
	if err = volume.ReserveStage(j.dir, int64(len(b))); err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(j.dir, "archive"), os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, writeErr := f.WriteAt(b, offset)
	if err = errors.Join(writeErr, f.Close()); err != nil {
		return err
	}
	j.status.Received += int64(len(b))
	return nil
}

func (s *Jobs) Prepare(owner string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.owned(owner)
	if err != nil {
		return err
	}
	if j.status.Phase != "upload" || j.status.Size != j.status.Received {
		return ErrState
	}
	s.run(j, "checking", func(ctx context.Context) (Status, error) {
		f, err := os.Open(filepath.Join(j.dir, "archive"))
		if err != nil {
			return Status{}, err
		}
		defer f.Close()
		p := filepath.Join(j.dir, "projection")
		inv, err := codec.Extract(ctx, f, p, j.key)
		if err != nil {
			return Status{}, err
		}
		r, err := s.store.Prepare(ctx, p, j.key, inv)
		if err != nil {
			return Status{}, err
		}
		if err = validateReview(r, inv); err != nil {
			return Status{}, err
		}
		if err = os.Remove(filepath.Join(j.dir, "archive")); err != nil {
			return Status{}, err
		}
		var token [24]byte
		if _, err = rand.Read(token[:]); err != nil {
			return Status{}, err
		}
		return Status{Phase: "review", Inventory: &inv, Review: &r, Confirmation: hex.EncodeToString(token[:])}, nil
	})
	return nil
}

func (s *Jobs) Replace(owner, confirmation, phrase string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.owned(owner)
	if err != nil {
		return err
	}
	if j.status.Phase != "review" || phrase != "REPLACE" || j.status.Confirmation != confirmation {
		return ErrState
	}
	revision := j.status.Review.Revision
	review := j.status.Review
	s.run(j, "restoring", func(ctx context.Context) (Status, error) {
		ctx = context.WithValue(ctx, sessionBindingKey{}, j.owner)
		if err := s.store.Replace(ctx, filepath.Join(j.dir, "projection"), revision, j.key); err != nil {
			return Status{}, err
		}
		if err := volume.RemoveStage(j.dir); err != nil {
			return Status{Phase: "restored-cleanup-required", Review: review}, nil
		}
		return Status{Phase: "restored", Review: review}, nil
	})
	return nil
}

func (s *Jobs) Download(owner string) (io.ReadCloser, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.owned(owner)
	if err != nil {
		return nil, err
	}
	if j.status.Phase != "download" || j.streaming {
		return nil, ErrState
	}
	f, err := os.Open(filepath.Join(j.dir, "archive"))
	if err != nil {
		return nil, err
	}
	j.streaming = true
	return &transfer{File: f, finish: func() { s.mu.Lock(); defer s.mu.Unlock(); j.streaming = false; j.last = time.Now() }}, nil
}

type transfer struct {
	*os.File
	once   sync.Once
	finish func()
}

func (t *transfer) Close() error { err := t.File.Close(); t.once.Do(t.finish); return err }

func (s *Jobs) Cancel(owner string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	j, err := s.owned(owner)
	if err != nil {
		return err
	}
	if j.streaming || j.status.Phase == "restoring" || j.status.Phase == "recovery-required" {
		return ErrState
	}
	if j.busy {
		j.status.Phase = "cancelling"
		j.cancel()
		return nil
	}
	return s.remove(j)
}
