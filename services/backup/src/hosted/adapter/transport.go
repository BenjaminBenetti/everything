package adapter

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	volume "everything/backup/src/volume/adapter"
	"everything/backup/src/volume/model"
)

const maxWireBytes = model.MaxContentBytes + (1 << 30)
const OperationTimeout = 10 * time.Minute

type Operation struct {
	ID  string `json:"id,omitempty"`
	Job string `json:"job,omitempty"`
}
type header struct {
	ID        string    `json:"id"`
	Inventory Inventory `json:"inventory"`
}

func decode(r io.Reader, out any) error {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if err := d.Decode(out); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("extra request data")
	}
	return nil
}

func readHeader(r io.Reader) (h header, err error) {
	var n uint32
	if err = binary.Read(r, binary.BigEndian, &n); err != nil || n > maxInventoryBytes {
		return h, errors.New("invalid inventory size")
	}
	b := make([]byte, n)
	if _, err = io.ReadFull(r, b); err != nil {
		return h, err
	}
	err = decode(bytes.NewReader(b), &h)
	if len(h.Inventory.Images) > maxReferences || len(h.Inventory.Files) > maxReferences {
		return h, errors.New("inventory exceeds supported limit")
	}
	return h, err
}

// Endpoint has access only to its release storage volume and a purpose-specific peer credential.
// Archive contents cannot choose verbs, other services, credentials, a repository path or a claim.
func Endpoint(v Volume, token string) http.Handler {
	var lock sync.Mutex
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || len(token) < 16 || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+token)) != 1 {
			w.WriteHeader(403)
			return
		}
		if !lock.TryLock() {
			w.WriteHeader(409)
			return
		}
		defer lock.Unlock()
		ctx, cancel := context.WithTimeout(r.Context(), OperationTimeout)
		defer cancel()
		body := http.MaxBytesReader(w, r.Body, maxWireBytes+maxInventoryBytes+4)
		h, err := readHeader(body)
		verb := strings.TrimPrefix(r.URL.Path, "/")
		if err != nil || (verb != "probe" && !transaction.MatchString(h.ID)) {
			w.WriteHeader(400)
			return
		}
		if (v.Store == "images" && len(h.Inventory.Files) != 0) || (v.Store == "content" && len(h.Inventory.Images) != 0) {
			w.WriteHeader(400)
			return
		}
		if verb != "stage" && verb != "validate" {
			if b, e := io.ReadAll(io.LimitReader(body, 1)); e != nil || len(b) != 0 {
				w.WriteHeader(400)
				return
			}
		}
		var result any
		switch verb {
		case "probe":
			err = v.Probe()
		case "inspect":
			result, err = v.Inspect(ctx)
		case "commit", "abort":
			err = v.Resolve(ctx, h.ID, verb == "commit")
		case "capture", "stage", "validate":
			var tmp string
			tmp, err = os.MkdirTemp(v.Scratch, "transfer-")
			if err == nil {
				defer volume.RemoveStage(tmp)
				tree := filepath.Join(tmp, "objects")
				if verb == "capture" {
					err = v.Capture(ctx, tree, h.Inventory)
					if err == nil {
						w.Header().Set("Content-Type", "application/x-tar")
						w.WriteHeader(200)
						_ = WriteBlobs(ctx, w, tree, v.Store)
						return
					}
				} else if err = ReadBlobs(ctx, body, tree, v.Store); err == nil {
					if verb == "stage" {
						err = v.Stage(ctx, h.ID, tree, h.Inventory)
					} else {
						err = v.Validate(ctx, tree, h.Inventory)
					}
				}
			}
		default:
			w.WriteHeader(404)
			return
		}
		if err != nil {
			w.WriteHeader(409)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(result)
	})
}

// Peer translates a private driver request into one bounded internal transfer. Only the composition
// root chooses the remote endpoint. The remote owner has no access to the shared job volume.
type Peer struct {
	Store, Jobs, URL, Token string
	Client                  *http.Client
}

func (p Peer) Apply(ctx context.Context, verb string, in Operation) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, OperationTimeout)
	defer cancel()
	h := header{ID: in.ID}
	var dir string
	switch verb {
	case "capture", "validate", "stage":
		if !transaction.MatchString(in.ID) || !job.MatchString(in.Job) {
			return nil, errors.New("invalid hosted job")
		}
		projection := filepath.Join(p.Jobs, in.Job, "projection")
		dir = filepath.Join(projection, p.Store)
		inv, err := ReadInventory(ctx, filepath.Join(projection, "artifacts"), p.Store)
		if err != nil {
			return nil, err
		}
		h.Inventory = inv
	case "probe", "commit", "abort", "inspect":
	default:
		return nil, errors.New("unexpected hosted operation")
	}
	b, err := json.Marshal(h)
	if err != nil || len(b) > maxInventoryBytes {
		return nil, errors.New("hosted inventory too large")
	}
	var pre bytes.Buffer
	if err = binary.Write(&pre, binary.BigEndian, uint32(len(b))); err != nil {
		return nil, err
	}
	pre.Write(b)
	var payload io.Reader = &pre
	var done chan error
	var reader *io.PipeReader
	if verb == "stage" || verb == "validate" {
		var writer *io.PipeWriter
		reader, writer = io.Pipe()
		done = make(chan error, 1)
		go func() { err := WriteBlobs(ctx, writer, dir, p.Store); writer.CloseWithError(err); done <- err }()
		defer func() { reader.Close(); <-done }()
		payload = io.MultiReader(&pre, reader)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", p.URL+"/"+verb, payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+p.Token)
	req.Header.Set("Content-Type", "application/octet-stream")
	// Do not follow redirects or consult environment proxy configuration.
	resp, err := p.Client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, errors.New("hosted owner refused the storage operation")
	}
	if verb == "capture" {
		if resp.Header.Get("Content-Type") != "application/x-tar" {
			return nil, errors.New("invalid hosted transfer response")
		}
		if err = ReadBlobs(ctx, resp.Body, dir, p.Store); err != nil {
			return nil, err
		}
		return nil, nil
	}
	var result any
	response, err := io.ReadAll(io.LimitReader(resp.Body, 4097))
	if err != nil || len(response) > 4096 {
		return nil, errors.New("invalid hosted owner response")
	}
	if err = decode(bytes.NewReader(response), &result); err != nil {
		return nil, err
	}
	return result, nil
}
