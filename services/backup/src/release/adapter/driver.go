// Package adapter coordinates the release's fixed storage owners on private Unix sockets.
// The writer fence is always acquired first and released last, including after restart.
package adapter

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"syscall"
	"time"

	admission "everything/backup/src/admission/adapter"
	"everything/backup/src/archive/codec"
	disk "everything/backup/src/disk/adapter"
	hosted "everything/backup/src/hosted/adapter"
	observe "everything/backup/src/observe/adapter"
	"everything/backup/src/restore/service"
)

// These names are chart-owned. An archive cannot select a participant or socket.
var owners = [...]string{"everything", "app-databases", "artifacts", "workspaces", "content", "images", "app-disks", "credentials", "realm", "fleet-definitions", "telemetry"}

// Secret staging reads the destination catalog before its PostgreSQL owner takes an exclusive
// replacement lock. Capture still writes the catalog before the dependent owners.
var credentialsFirst = [...]string{"everything", "app-databases", "credentials", "artifacts", "workspaces", "content", "images", "app-disks", "realm", "fleet-definitions", "telemetry"}
var stageOwners = [...]string{"everything", "app-databases", "credentials", "app-disks", "artifacts", "workspaces", "content", "images", "realm", "fleet-definitions", "telemetry"}
var transactionID = regexp.MustCompile("^[a-f0-9]{32}$")
var jobName = regexp.MustCompile("^job-[0-9]+$")

// Stage Fleet last. Its daemon stays off from copying the candidate through the storage
// decision, so an unrelated telemetry transfer shouldn't extend that interruption.
func fleetLast(order []string) []string {
	result := slices.Clone(order)
	i := slices.Index(result, "fleet-definitions")
	return append(slices.Delete(result, i, i+1), "fleet-definitions")
}

// Accept exactly a prefix of a released vote order, including decisions from earlier hosts.
func validParticipants(names []string) bool {
	if len(names) > len(owners) {
		return false
	}
	for _, order := range [][]string{owners[:], credentialsFirst[:], stageOwners[:], fleetLast(owners[:]), fleetLast(stageOwners[:])} {
		if slices.Equal(names, order[:len(names)]) {
			return true
		}
	}
	return false
}

// Driver keeps recovery decisions outside the disposable upload directories.
type Driver struct {
	Sockets, Journal string
	RuntimeSocket    string
	Hosted           map[string]hosted.Peer
	Disks            *disk.Owner
	Observe          *observe.Owner
	Admission        []admission.Peer
}

type request struct {
	Session string `json:"session,omitempty"`
	Commit  bool   `json:"commit,omitempty"`
	Vote    string `json:"vote,omitempty"`
	ID      string `json:"id,omitempty"`
	Job     string `json:"job,omitempty"`
	Key     string `json:"key,omitempty"`
}
type inspection struct {
	Revision string       `json:"revision"`
	Totals   codec.Totals `json:"totals"`
}
type decision struct {
	Resolved     bool              `json:"resolved,omitempty"`
	Votes        map[string]string `json:"votes,omitempty"`
	ID           string            `json:"id"`
	Participants []string          `json:"participants"`
	Commit       bool              `json:"commit"`
}

// call reaches exactly one local chart-owned socket, with no redirects or network fallback.
func (d Driver) call(ctx context.Context, owner, verb string, in request, result any) (failure error) {
	defer func() {
		if failure != nil {
			failure = &service.StorageFailure{Store: owner, Cause: failure}
		}
	}()
	if owner == "telemetry" && d.Observe != nil {
		out, err := d.Observe.Apply(ctx, verb, in.ID, in.Job)
		if err != nil {
			return fmt.Errorf("%s %s: %w", owner, verb, err)
		}
		if result == nil {
			return nil
		}
		body, err := json.Marshal(out)
		if err != nil {
			return err
		}
		return json.Unmarshal(body, result)
	}
	if owner == "app-disks" && d.Disks != nil {
		out, err := d.Disks.Apply(ctx, verb, in.ID, in.Job)
		if err != nil || result == nil {
			return err
		}
		data, err := json.Marshal(out)
		if err != nil {
			return err
		}
		return json.Unmarshal(data, result)
	}
	if peer, ok := d.Hosted[owner]; ok {
		out, err := peer.Apply(ctx, verb, hosted.Operation{ID: in.ID, Job: in.Job})
		if err != nil || result == nil {
			return err
		}
		body, err := json.Marshal(out)
		if err != nil {
			return err
		}
		return json.Unmarshal(body, result)
	}
	if owner != "everything" && owner != "credentials" && owner != "realm" {
		in.Key = ""
	}
	if owner == "everything" && verb == "stage" {
		in.Session = service.SessionBinding(ctx)
	}
	socket := filepath.Join(d.Sockets, owner, "private", "owner.sock")
	if owner == "runtime" && d.RuntimeSocket != "" {
		socket = d.RuntimeSocket
	}
	transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}
	defer transport.CloseIdleConnections()
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	defer clear(body)
	req, err := http.NewRequestWithContext(ctx, "POST", "http://local/"+verb, bytes.NewReader(body))
	if err != nil {
		return err
	}
	res, err := transport.RoundTrip(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errors.New("storage owner unavailable")
	}
	data, err := io.ReadAll(io.LimitReader(res.Body, 16385))
	if err != nil || len(data) > 16384 {
		return errors.New("invalid storage owner response")
	}
	if result != nil {
		return json.Unmarshal(data, result)
	}
	return nil
}

// Available checks the runtime fence and every required storage owner before admitting jobs.
func (d Driver) Available(ctx context.Context) error {
	for _, p := range d.Admission {
		if e := p.Call(ctx, "probe", ""); e != nil {
			return e
		}
	}
	for _, name := range append([]string{"runtime"}, owners[:]...) {
		if err := d.call(ctx, name, "probe", request{}, nil); err != nil {
			return err
		}
	}
	return nil
}

func (d Driver) journalFile() string { return filepath.Join(d.Journal, "decision") }
func (d Driver) syncDir() error {
	dir, err := os.Open(d.Journal)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
func (d Driver) record(j decision) error {
	data, err := json.Marshal(j)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(d.journalFile()+".tmp", os.O_TRUNC|os.O_CREATE|os.O_WRONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	_, err = file.Write(data)
	err = errors.Join(err, file.Sync(), file.Close())
	if err != nil {
		return err
	}
	if err = os.Rename(d.journalFile()+".tmp", d.journalFile()); err != nil {
		return err
	}
	return d.syncDir()
}

// Recover replays the last durable decision. Participants accept repeated decisions for the same
// transaction. A lost reply or unavailable owner leaves the journal and the local fence in place.
func (d Driver) Recover(ctx context.Context) error {
	raw, err := os.ReadFile(d.journalFile())
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err = d.syncDir(); err != nil {
		return err
	}
	var j decision
	if json.Unmarshal(raw, &j) != nil || !transactionID.MatchString(j.ID) || !validParticipants(j.Participants) {
		return errors.New("invalid activation journal")
	}
	if j.Commit && len(j.Participants) != len(owners) {
		return errors.New("incomplete commit decision")
	}
	verb := "abort"
	if j.Commit {
		verb = "commit"
	}
	if !j.Resolved && len(j.Participants) > 0 {
		for _, name := range j.Participants {
			if err = d.call(ctx, name, verb, request{ID: j.ID, Vote: j.Votes[name]}, nil); err != nil {
				return err
			}
		}
		// A native writer may serve new changes as soon as its own resume succeeds.
		// Never replay an already applied data generation after admission has reopened.
		j.Resolved = true
		if err = d.record(j); err != nil {
			return err
		}
	}
	for _, p := range d.Admission {
		if err = p.Call(ctx, "resume", j.ID); err != nil {
			return err
		}
	}
	if d.Disks != nil {
		if err = d.Disks.Resume(ctx, j.ID, j.Commit); err != nil {
			return err
		}
	}
	if d.Observe != nil {
		if _, err = d.Observe.Apply(ctx, "resume", j.ID, ""); err != nil {
			return err
		}
	}
	if err = d.call(ctx, "runtime", "resume", request{ID: j.ID, Commit: j.Commit}, nil); err != nil {
		return err
	}
	if err = os.Remove(d.journalFile()); err != nil {
		return err
	}
	return d.syncDir()
}

func (d Driver) begin(ctx context.Context, p, key string) (decision, request, error) {
	var j decision
	if err := d.Recover(ctx); err != nil {
		return j, request{}, err
	}
	if err := d.Available(ctx); err != nil {
		return j, request{}, err
	}
	name := filepath.Base(filepath.Dir(p))
	if !jobName.MatchString(name) || filepath.Base(p) != "projection" {
		return j, request{}, errors.New("invalid staging job")
	}
	var id [16]byte
	if _, err := rand.Read(id[:]); err != nil {
		return j, request{}, err
	}
	j.ID = hex.EncodeToString(id[:])
	// Persist before asking the runtime to acquire its local durable fence.
	if err := d.record(j); err != nil {
		return j, request{}, err
	}
	in := request{ID: j.ID, Job: name, Key: key}
	if err := d.call(ctx, "runtime", "pause", request{ID: j.ID}, nil); err != nil {
		return j, in, err
	}
	for _, p := range d.Admission {
		if err := p.Call(ctx, "pause", j.ID); err != nil {
			return j, in, err
		}
	}
	if d.Observe != nil {
		if _, err := d.Observe.Apply(ctx, "pause", j.ID, ""); err != nil {
			return j, in, fmt.Errorf("park telemetry: %w", err)
		}
	}
	if d.Disks != nil {
		return j, in, d.Disks.Pause(ctx, j.ID)
	}
	return j, in, nil
}

func (d Driver) Capture(ctx context.Context, p, key string) (err error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	_, in, err := d.begin(ctx, p, key)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, d.Recover(ctx)) }()
	if err = os.Mkdir(p, 0700); err != nil {
		return err
	}
	for _, name := range owners {
		if err = d.call(ctx, name, "capture", in, nil); err != nil {
			return err
		}
	}
	return nil
}

func (d Driver) inspect(ctx context.Context, in request) (string, map[string]codec.Totals, error) {
	digest := sha256.New()
	totals := make(map[string]codec.Totals)
	for _, name := range owners {
		var result inspection
		if err := d.call(ctx, name, "inspect", request{ID: in.ID}, &result); err != nil {
			return "", nil, err
		}
		raw, err := hex.DecodeString(result.Revision)
		if err != nil || len(raw) != 32 {
			return "", nil, errors.New("invalid owner revision")
		}
		digest.Write(raw)
		totals[name] = result.Totals
	}
	return hex.EncodeToString(digest.Sum(nil)), totals, nil
}

func (d Driver) Prepare(ctx context.Context, p, key string, inv codec.Inventory) (r service.Review, err error) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	_, in, err := d.begin(ctx, p, key)
	if err != nil {
		return r, err
	}
	defer func() { err = errors.Join(err, d.Recover(ctx)) }()
	r.Revision, r.Existing, err = d.inspect(ctx, in)
	if err != nil {
		return r, err
	}
	for _, name := range owners {
		if err = d.call(ctx, name, "validate", in, nil); err != nil {
			return r, err
		}
		r.RequiredBytes += inv.Stores[name].Bytes
	}
	if d.Disks != nil {
		r.DiskBytes, err = d.Disks.Capacity(ctx, p)
		if err != nil {
			return r, err
		}
	}
	var st syscall.Statfs_t
	if err = syscall.Statfs(p, &st); err != nil {
		return r, err
	}
	r.AvailableBytes = int64(st.Bavail) * st.Bsize
	r.Reconnect = []string{"ChatGPT", "Fleet CLI"}
	return r, nil
}

func (d Driver) Replace(ctx context.Context, p, revision, key string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	j, in, err := d.begin(ctx, p, key)
	if err != nil {
		return err
	}
	current, _, err := d.inspect(ctx, in)
	if err != nil {
		return err
	}
	if current != revision {
		return service.ErrState
	}
	j.Votes = make(map[string]string)
	order := stageOwners[:]
	if d.Disks == nil && len(d.Hosted) == 0 {
		order = owners[:]
	}
	for _, name := range fleetLast(order) {
		j.Participants = append(j.Participants, name)
		// The owner may prepare successfully even if its response is lost.
		if err = d.record(j); err != nil {
			return err
		}
		var result struct {
			Vote string `json:"vote"`
		}
		if err = d.call(ctx, name, "stage", in, &result); err != nil {
			return fmt.Errorf("prepare %s: %w", name, err)
		}
		if name == "everything" || name == "artifacts" || name == "app-databases" {
			if _, err = strconv.ParseUint(result.Vote, 10, 64); err != nil {
				return errors.New("invalid PostgreSQL transaction vote")
			}
			j.Votes[name] = result.Vote
		}
	}
	j.Commit = true
	if err = d.record(j); err != nil {
		// A failed directory sync may follow a successful rename. Recovery syncs that decision
		// before contacting any owner. Preserve its outcome for the operator.
		raw, readErr := os.ReadFile(d.journalFile())
		var saved decision
		if readErr == nil && json.Unmarshal(raw, &saved) == nil && saved.ID == j.ID && saved.Commit {
			return errors.Join(service.ErrCommitPending, err)
		}
		return err
	}
	if err = d.Recover(ctx); err != nil {
		return errors.Join(service.ErrCommitPending, err)
	}
	return nil
}
