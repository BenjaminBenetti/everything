package restore_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"everything/backup/src/archive/codec"
	"everything/backup/src/restore/service"
)

// Public synthetic test vectors.
const unicodePassword = "  Hütte am See — 雨の日 🌧 nine  "
const keyShapedPassword = "Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA"

// keyRecorder records which key each storage owner call receives.
type keyRecorder struct {
	service.Storage
	mu    sync.Mutex
	calls []string
	keys  []string
}

func (r *keyRecorder) add(verb, key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, verb)
	r.keys = append(r.keys, key)
}
func (r *keyRecorder) Capture(ctx context.Context, p, k string) error {
	r.add("capture", k)
	return r.Storage.Capture(ctx, p, k)
}
func (r *keyRecorder) Prepare(ctx context.Context, p, k string, i codec.Inventory) (service.Review, error) {
	r.add("prepare", k)
	return r.Storage.Prepare(ctx, p, k, i)
}
func (r *keyRecorder) Replace(ctx context.Context, p, rev, k string) error {
	r.add("replace", k)
	return r.Storage.Replace(ctx, p, rev, k)
}
func (r *keyRecorder) take() ([]string, []string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	calls, keys := r.calls, r.keys
	r.calls, r.keys = nil, nil
	return calls, keys
}

func recorded(t *testing.T, site string) (*installation, *keyRecorder) {
	t.Helper()
	recorder := &keyRecorder{}
	instance := newInstanceWith(t, site, func(s service.Storage) service.Storage {
		recorder.Storage = s
		return recorder
	})
	return instance, recorder
}

func canonicalRoot(t *testing.T, key string) {
	t.Helper()
	raw, err := base64.RawURLEncoding.Strict().DecodeString(key)
	if err != nil || len(raw) != 32 || len(key) != 43 {
		t.Fatal("an owner received something other than a canonical root key")
	}
}

// settle waits for a background phase to finish and returns the raw and parsed status.
func (s *installation) settle(t *testing.T) ([]byte, service.Status) {
	t.Helper()
	end := time.Now().Add(2 * time.Minute)
	for time.Now().Before(end) {
		res := s.call(t, "status", s.session, "", nil)
		var status service.Status
		if res.Code != 200 || json.Unmarshal(res.Body.Bytes(), &status) != nil {
			t.Fatal("invalid fixture status")
		}
		switch status.Phase {
		case "exporting", "checking", "restoring", "cancelling":
			time.Sleep(30 * time.Millisecond)
		default:
			return res.Body.Bytes(), status
		}
	}
	t.Fatal("fixture timeout")
	return nil, service.Status{}
}

func (s *installation) exportFile(t *testing.T, credential map[string]any) []byte {
	t.Helper()
	s.send(t, "export", credential, 204)
	if _, status := s.settle(t); status.Phase != "download" {
		t.Fatalf("export ended in %s", status.Phase)
	}
	res := s.call(t, "download", s.session, "", nil)
	if res.Code != 200 {
		t.Fatal("download failed")
	}
	s.send(t, "cancel", nil, 204)
	return res.Body.Bytes()
}

// importFile uploads with an explicit credential and returns the settled status.
func (s *installation) importFile(t *testing.T, file []byte, credential map[string]any) ([]byte, service.Status) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "upload.evb")
	if err := os.WriteFile(path, file, 0600); err != nil {
		t.Fatal(err)
	}
	body := map[string]any{"size": len(file)}
	for k, v := range credential {
		body[k] = v
	}
	s.send(t, "import", body, 204)
	for offset := 0; offset < len(file); offset += service.PartBytes {
		part := file[offset:min(offset+service.PartBytes, len(file))]
		if s.call(t, "part", s.session, strconv.Itoa(offset), bytes.NewReader(part)).Code != 204 {
			t.Fatal("part upload failed")
		}
	}
	s.send(t, "prepare", nil, 204)
	return s.settle(t)
}

func randomKey() string {
	var raw [32]byte
	rand.Read(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:])
}

func TestPasswordBackupRestoresOnIndependentInstallation(t *testing.T) {
	source, sourceOwner := recorded(t, "source")
	destination, destinationOwner := recorded(t, "destination")
	file := source.exportFile(t, map[string]any{"backupPassword": unicodePassword})
	calls, keys := sourceOwner.take()
	if len(calls) != 1 || calls[0] != "capture" {
		t.Fatalf("unexpected owner calls %v", calls)
	}
	root := keys[0]
	canonicalRoot(t, root)
	if string(file[:8]) != "EVRYBAK\x02" || bytes.Contains(file, []byte(unicodePassword)) || bytes.Contains(file, []byte(root)) {
		t.Fatal("unexpected password archive")
	}

	// A wrong password and the wrong credential type both fail before any owner validates.
	for _, attempt := range []struct {
		credential map[string]any
		reason     string
	}{
		{map[string]any{"backupPassword": strings.TrimSpace(unicodePassword)}, "password"},
		{map[string]any{"recoveryKey": randomKey()}, "password-required"},
		{map[string]any{"recoveryKey": root}, "password-required"},
	} {
		raw, status := destination.importFile(t, file, attempt.credential)
		if status.Phase != "failed" || status.Reason != attempt.reason || status.Inventory != nil {
			t.Fatalf("got %s/%s, want failed/%s", status.Phase, status.Reason, attempt.reason)
		}
		if bytes.Contains(raw, []byte(root)) || bytes.Contains(raw, []byte("Hütte")) {
			t.Fatal("status exposed a secret")
		}
		if calls, _ := destinationOwner.take(); len(calls) != 0 {
			t.Fatalf("owner called before the header was verified: %v", calls)
		}
		destination.send(t, "cancel", nil, 204)
	}

	raw, preview := destination.importFile(t, file, map[string]any{"backupPassword": unicodePassword})
	if preview.Phase != "review" || preview.Protection != "password" || preview.Inventory.Version != 1 {
		t.Fatalf("review: %s/%s", preview.Phase, preview.Reason)
	}
	if bytes.Contains(raw, []byte(root)) || bytes.Contains(raw, []byte("Hütte")) {
		t.Fatal("review exposed a secret")
	}
	destination.send(t, "replace", map[string]string{"phrase": "REPLACE", "confirmation": preview.Confirmation}, 204)
	if _, status := destination.settle(t); status.Phase != "restored" {
		t.Fatalf("restore ended in %s", status.Phase)
	}
	// The fixture's inner store sealed fields under the root at capture and opened them at
	// prepare: every owner call on both installations used the same canonical root.
	calls, keys = destinationOwner.take()
	if strings.Join(calls, ",") != "prepare,replace" || keys[0] != root || keys[1] != root {
		t.Fatalf("destination owners did not receive the archive's root: %v", calls)
	}
	destination.fixture(t, "check", map[string]string{"site": "destination"})
	destination.send(t, "cancel", nil, 204)
}

func TestCredentialTypeIsChosenNeverGuessed(t *testing.T) {
	instance, owner := recorded(t, "destination")
	// The same 43-character string as a password writes format 2, and as a key format 1.
	protected := instance.exportFile(t, map[string]any{"backupPassword": keyShapedPassword})
	legacy := instance.exportFile(t, map[string]any{"recoveryKey": keyShapedPassword})
	_, keys := owner.take()
	if keys[0] == keyShapedPassword || keys[1] != keyShapedPassword {
		t.Fatal("the password was used as a key")
	}
	if string(protected[:8]) != "EVRYBAK\x02" || string(legacy[:8]) != "EVRYBAK\x01" {
		t.Fatal("unexpected formats")
	}
	for _, attempt := range []struct {
		file       []byte
		credential map[string]any
		phase      string
		reason     string
	}{
		{protected, map[string]any{"recoveryKey": keyShapedPassword}, "failed", "password-required"},
		{legacy, map[string]any{"backupPassword": keyShapedPassword}, "failed", "recovery-key-required"},
		{protected, map[string]any{"backupPassword": keyShapedPassword}, "review", ""},
		{legacy, map[string]any{"recoveryKey": keyShapedPassword}, "review", ""},
	} {
		_, status := instance.importFile(t, attempt.file, attempt.credential)
		if status.Phase != attempt.phase || status.Reason != attempt.reason {
			t.Fatalf("got %s/%s, want %s/%s", status.Phase, status.Reason, attempt.phase, attempt.reason)
		}
		instance.send(t, "cancel", nil, 204)
	}
	calls, keys := owner.take()
	if strings.Join(calls, ",") != "prepare,prepare" || keys[0] == keyShapedPassword || keys[1] != keyShapedPassword {
		t.Fatalf("unexpected owner calls %v", calls)
	}
}

func TestPasswordRequestValidation(t *testing.T) {
	instance, owner := recorded(t, "destination")
	astral := strings.Repeat(`🌧`, 256)
	for _, c := range []struct {
		name string
		body string
		want int
	}{
		{"both credentials", `{"recoveryKey":"` + randomKey() + `","backupPassword":"` + unicodePassword + `"}`, 400},
		{"empty password", `{"backupPassword":""}`, 400},
		{"11 characters", `{"backupPassword":"elevenchars"}`, 400},
		{"257 characters", `{"backupPassword":"` + strings.Repeat("a", 257) + `"}`, 400},
		{"control character", `{"backupPassword":"twelve chars\nplus"}`, 400},
		{"unknown field", `{"backupPassword":"` + unicodePassword + `","password":"x"}`, 400},
		// Presence, not emptiness, names a credential: an empty or null second field still counts.
		{"password with empty key", `{"backupPassword":"` + unicodePassword + `","recoveryKey":""}`, 400},
		{"password with null key", `{"backupPassword":"` + unicodePassword + `","recoveryKey":null}`, 400},
		{"key with empty password", `{"recoveryKey":"` + randomKey() + `","backupPassword":""}`, 400},
		{"key with null password", `{"recoveryKey":"` + randomKey() + `","backupPassword":null}`, 400},
		{"null password", `{"backupPassword":null}`, 400},
		{"null key", `{"recoveryKey":null}`, 400},
		{"numeric password", `{"backupPassword":123456789012}`, 400},
		{"raw invalid UTF-8", "{\"backupPassword\":\"twelve chars \xff plus\"}", 400},
		{"invalid key is unchanged", `{"recoveryKey":"short"}`, 403},
		{"missing credential is unchanged", `{}`, 403},
		{"escaped 256-character password", `{"backupPassword":"` + astral + `"}`, 204},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := instance.call(t, "export", instance.session, "", strings.NewReader(c.body)).Code; got != c.want {
				t.Fatalf("got %d, want %d", got, c.want)
			}
			if c.want == 204 {
				if _, status := instance.settle(t); status.Phase != "download" || status.Protection != "password" {
					t.Fatalf("export ended in %s", status.Phase)
				}
				instance.send(t, "cancel", nil, 204)
			}
		})
	}
	if calls, _ := owner.take(); len(calls) != 1 {
		t.Fatalf("rejected requests reached the owner: %v", calls)
	}
	// Imports follow the same rule, before any upload is reserved.
	for _, body := range []string{
		`{"size":906,"backupPassword":"` + unicodePassword + `","recoveryKey":""}`,
		`{"size":906,"recoveryKey":"` + randomKey() + `","backupPassword":null}`,
		`{"size":906,"backupPassword":null}`,
	} {
		if got := instance.call(t, "import", instance.session, "", strings.NewReader(body)).Code; got != 400 {
			t.Fatalf("import %s: got %d", body, got)
		}
	}
	if _, status := instance.settle(t); status.Phase != "idle" {
		t.Fatalf("a rejected import reserved a job: %s", status.Phase)
	}
}
