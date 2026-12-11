// Package controller serves the internal Unix socket used by the browser-session gateway.
package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"time"
	"unicode/utf8"

	"everything/backup/src/restore/service"
)

// The gateway supplies a SHA-256 session binding; client credentials never reach this process.
var binding = regexp.MustCompile("^[0-9a-f]{64}$")

// A request names its credential: recoveryKey (format 1) or backupPassword (format 2), never both.
// Raw fields keep presence visible, so a null or empty field still counts as named.
type start struct {
	RecoveryKey    json.RawMessage `json:"recoveryKey"`
	BackupPassword json.RawMessage `json:"backupPassword"`
	Size           int64           `json:"size"`
}

// text decodes one present credential field. Only a JSON string of valid UTF-8 is accepted.
func text(raw json.RawMessage) (string, bool) {
	var value string
	raw = bytes.TrimSpace(raw)
	if !utf8.Valid(raw) || bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, &value) != nil {
		return "", false
	}
	return value, true
}

// credential enforces exactly one named credential by field presence, not by its value. A
// request naming neither keeps format 1's original refusal in Start.
func (b start) credential() (service.Credential, bool) {
	switch {
	case b.RecoveryKey != nil && b.BackupPassword != nil:
		return service.Credential{}, false
	case b.BackupPassword != nil:
		password, ok := text(b.BackupPassword)
		if !ok || password == "" {
			return service.Credential{}, false
		}
		return service.Credential{Password: []byte(password)}, true
	case b.RecoveryKey != nil:
		key, ok := text(b.RecoveryKey)
		return service.Credential{RecoveryKey: key}, ok
	}
	return service.Credential{}, true
}

type replace struct {
	Confirmation string `json:"confirmation"`
	Phrase       string `json:"phrase"`
}

// The bound fits a 256-character password even if every character arrives as a JSON
// surrogate-pair escape (12 bytes each).
func input(w http.ResponseWriter, r *http.Request, v any) bool {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	d.DisallowUnknownFields()
	return d.Decode(v) == nil && d.Decode(new(any)) == io.EOF
}

// Handler receives only fixed local operations. Errors, file paths and adapter output never
// enter an HTTP response, logs or the URL.
func Handler(s *service.Jobs) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		owner := r.Header.Get("X-Backup-Session")
		if !binding.MatchString(owner) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.Method != "POST" {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		if r.URL.Path == "/status" {
			ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
			err := s.Available(ctx)
			cancel()
			if err != nil {
				if store := service.FailureStore(err); store != "" {
					w.Header().Set("X-Backup-Store", store)
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		var err error
		switch r.URL.Path {
		case "/status":
			var status service.Status
			status, err = s.Status(owner)
			if err == nil {
				w.Header().Set("Content-Type", "application/json")
				json.NewEncoder(w).Encode(status)
				return
			}
		case "/export", "/import":
			var b start
			if !input(w, r, &b) {
				w.WriteHeader(400)
				return
			}
			credential, ok := b.credential()
			clear(b.BackupPassword)
			if !ok {
				w.WriteHeader(400)
				return
			}
			err = s.Start(owner, credential, r.URL.Path[1:], b.Size)
			clear(credential.Password)
		case "/part":
			offset, e := strconv.ParseInt(r.Header.Get("X-Backup-Offset"), 10, 64)
			b, readErr := io.ReadAll(http.MaxBytesReader(w, r.Body, service.PartBytes))
			if e != nil || readErr != nil {
				w.WriteHeader(400)
				return
			}
			err = s.Part(owner, offset, b)
		case "/prepare":
			err = s.Prepare(owner)
		case "/replace":
			var b replace
			if !input(w, r, &b) {
				w.WriteHeader(400)
				return
			}
			err = s.Replace(owner, b.Confirmation, b.Phrase)
		case "/cancel":
			err = s.Cancel(owner)
		case "/download":
			var file io.ReadCloser
			file, err = s.Download(owner)
			if err == nil {
				defer file.Close()
				_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(2 * time.Hour))
				w.Header().Set("Content-Type", "application/octet-stream")
				w.Header().Set("Content-Disposition", `attachment; filename="everything.evb"`)
				if _, copyErr := io.Copy(w, file); copyErr != nil {
					panic(http.ErrAbortHandler)
				}
				return
			}
		default:
			w.WriteHeader(404)
			return
		}
		switch {
		case err == nil:
			w.WriteHeader(204)
		case errors.Is(err, service.ErrDenied):
			w.WriteHeader(403)
		case errors.Is(err, service.ErrInput):
			w.WriteHeader(400)
		case errors.Is(err, service.ErrState):
			w.WriteHeader(409)
		case errors.Is(err, service.ErrSpace):
			w.WriteHeader(507)
		default:
			w.WriteHeader(503)
		}
	})
}
