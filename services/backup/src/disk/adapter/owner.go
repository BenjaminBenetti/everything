package adapter

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"everything/backup/src/archive/codec"
	catalog "everything/backup/src/catalog/adapter"
	volume "everything/backup/src/volume/adapter"
)

var uuid = regexp.MustCompile("^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$")
var txID = regexp.MustCompile("^[a-f0-9]{32}$")
var jobName = regexp.MustCompile("^job-[0-9]+$")

const maxDisks = 256

// Owner runs in the unprivileged coordinator. Only this release's internal typed artifact API
// can bind a claim. Addresses for transient readers are computed from local settings and IDs.
type Owner struct {
	Jobs, Journal, Control, Namespace, Token string
	Client                                   *http.Client
	ReaderURL                                func(string, string) string
}
type Item struct {
	App    string `json:"app"`
	Owner  string `json:"owner"`
	Gi     int    `json:"gi"`
	Anchor string `json:"anchor,omitempty"`
}
type command struct {
	ID     string `json:"id"`
	App    string `json:"app"`
	Gi     int    `json:"gi"`
	Mode   string `json:"mode"`
	Anchor string `json:"anchor,omitempty"`
}
type appRow struct {
	ID      string `json:"id"`
	Kind    string `json:"kind"`
	Owner   string `json:"owner_id"`
	Running bool   `json:"running"`
	Disk    *int   `json:"disk_gi"`
	Live    *int   `json:"live_deployment"`
}

func strict(r io.Reader, value any) error {
	d := json.NewDecoder(r)
	d.DisallowUnknownFields()
	if err := d.Decode(value); err != nil {
		return err
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("unexpected disk inventory")
	}
	return nil
}

func (o Owner) control(ctx context.Context, verb string, in, out any) error {
	data, err := json.Marshal(in)
	if err != nil {
		return err
	}
	r, err := http.NewRequestWithContext(ctx, "POST", o.Control+"/internal/backup/v1/disks/"+verb, bytes.NewReader(data))
	if err != nil {
		return err
	}
	r.Header.Set("Authorization", "Bearer "+o.Token)
	r.Header.Set("Content-Type", "application/json")
	resp, err := o.Client.Do(r)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New("app disk owner declined the operation")
	}
	data, err = io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil || len(data) >= 1<<20 {
		return errors.New("invalid disk control response")
	}
	if out == nil {
		return nil
	}
	return strict(bytes.NewReader(data), out)
}
func (o Owner) Pause(ctx context.Context, id string) error {
	return o.control(ctx, "pause", map[string]string{"id": id}, nil)
}
func (o Owner) Resume(ctx context.Context, id string, replaced bool) error {
	return o.control(ctx, "resume", map[string]any{"id": id, "replaced": replaced}, nil)
}
func (o Owner) list(ctx context.Context, id string) ([]Item, error) {
	var out struct {
		Disks []Item `json:"disks"`
	}
	err := o.control(ctx, "list", map[string]string{"id": id}, &out)
	if err != nil {
		return nil, err
	}
	if err = valid(out.Disks, true); err != nil {
		return nil, err
	}
	return out.Disks, nil
}
func valid(items []Item, local bool) error {
	if items == nil || len(items) > maxDisks {
		return errors.New("app disk inventory exceeds 256 claims")
	}
	seen := map[string]bool{}
	for _, d := range items {
		if !uuid.MatchString(d.App) || d.Owner == "" || len(d.Owner) > 1024 || d.Gi < 1 || d.Gi > 50 || seen[d.App] || (local != (d.Anchor != "")) || len(d.Anchor) > 128 {
			return errors.New("invalid owned app disk")
		}
		seen[d.App] = true
	}
	return nil
}
func matchCatalog(ctx context.Context, projection string, items []Item) error {
	owned := map[string]Item{}
	for _, d := range items {
		owned[d.App] = d
	}
	returnErr := catalog.Read(ctx, filepath.Join(projection, "artifacts", "artifacts.rows"), func(a appRow) error {
		disk, has := owned[a.ID]
		if has {
			if disk.Owner != a.Owner || a.Kind != "dynamic" {
				return errors.New("app disk owner mismatch")
			}
			delete(owned, a.ID)
		} else if a.Kind == "dynamic" && a.Running && a.Live != nil && a.Disk != nil {
			return errors.New("required app disk is missing")
		}
		return nil
	})
	if returnErr != nil {
		return returnErr
	}
	if len(owned) != 0 {
		return errors.New("disk is absent from the saved app catalog")
	}
	return nil
}

func (o Owner) transfer(ctx context.Context, c command, body io.Reader, consume func(io.Reader) error) (err error) {
	var binding struct {
		Token string `json:"token"`
	}
	// The control owner may have allocated a reader before losing its reply.
	defer func() {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 35*time.Second)
		defer cancel()
		err = errors.Join(err, o.control(cleanup, "close", c, nil))
	}()
	if err = o.control(ctx, "open", c, &binding); err != nil {
		return err
	}
	if !regexp.MustCompile("^[a-f0-9]{64}$").MatchString(binding.Token) {
		return errors.New("invalid disk lease")
	}
	name := "disk-" + strings.ReplaceAll(c.App, "-", "") + "-" + c.ID[:16]
	endpoint := "http://" + name + "." + o.Namespace + ".svc:8097"
	if o.ReaderURL != nil {
		endpoint = o.ReaderURL(c.App, c.Mode)
	}
	r, err := http.NewRequestWithContext(ctx, "POST", endpoint+"/"+c.Mode, body)
	if err != nil {
		return err
	}
	r.Header.Set("Authorization", "Bearer "+binding.Token)
	resp, err := o.Client.Do(r)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if c.Mode == "populate" {
		if resp.StatusCode != 204 {
			return errors.New("disk candidate refused the stream")
		}
		return nil
	}
	if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != "application/x-tar" {
		return errors.New("invalid disk snapshot")
	}
	return consume(io.LimitReader(resp.Body, codec.MaxTarBytes+1))
}
func (o Owner) check(ctx context.Context, r io.Reader) (codec.Inventory, error) {
	t, err := os.MkdirTemp(filepath.Dir(o.Jobs), "disk-check-")
	if err != nil {
		return codec.Inventory{}, err
	}
	defer volume.RemoveStage(t)
	return codec.ReadMountedDisk(ctx, r, filepath.Join(t, "unpacked"))
}
func (o Owner) inspect(ctx context.Context, id string) (any, error) {
	disks, err := o.list(ctx, id)
	if err != nil {
		return nil, err
	}
	hash := sha256.New()
	var count codec.Totals
	for _, d := range disks {
		err = o.transfer(ctx, command{id, d.App, d.Gi, "capture", d.Anchor}, nil, func(r io.Reader) error {
			inv, err := o.check(ctx, r)
			if err != nil {
				return err
			}
			fmt.Fprintf(hash, "%q %d %q %q %s\n", d.App, d.Gi, d.Owner, d.Anchor, inv.SHA256)
			t := inv.Stores["app-disks"]
			count.Files += t.Files
			count.Directories += t.Directories
			count.Bytes += t.Bytes
			return nil
		})
		if err != nil {
			return nil, err
		}
	}
	return map[string]any{"revision": hex.EncodeToString(hash.Sum(nil)), "totals": count}, nil
}
func (o Owner) capture(ctx context.Context, id, projection, dir string) error {
	disks, err := o.list(ctx, id)
	if err != nil {
		return err
	}
	if err = matchCatalog(ctx, projection, disks); err != nil {
		return err
	}
	if err = os.Mkdir(dir, 0700); err != nil {
		return err
	}
	for i, d := range disks {
		err = o.transfer(ctx, command{id, d.App, d.Gi, "capture", d.Anchor}, nil, func(r io.Reader) error {
			f, err := os.OpenFile(filepath.Join(dir, d.App+".tar"), os.O_EXCL|os.O_WRONLY|os.O_CREATE, 0600)
			if err != nil {
				return err
			}
			_, err = o.check(ctx, io.TeeReader(r, f))
			return errors.Join(err, f.Sync(), f.Close())
		})
		if err != nil {
			return err
		}
		disks[i].Anchor = ""
	}
	b, err := json.Marshal(disks)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(dir, "disks.json"), b, 0600)
}
func (o Owner) incoming(ctx context.Context, dir string, check bool) ([]Item, error) {
	f, err := os.Open(filepath.Join(dir, "disks.json"))
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var incoming []Item
	st, err := f.Stat()
	if err != nil || st.Size() > 1<<20 {
		return nil, errors.New("disk inventory too large")
	}
	if err = strict(f, &incoming); err != nil {
		return nil, err
	}
	if err = valid(incoming, false); err != nil {
		return nil, err
	}
	if err = matchCatalog(ctx, filepath.Dir(dir), incoming); err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != len(incoming)+1 {
		return nil, errors.New("unclassified app disk content")
	}
	for _, d := range incoming {
		p := filepath.Join(dir, d.App+".tar")
		st, err := os.Lstat(p)
		if err != nil || !st.Mode().IsRegular() || st.Size() > codec.MaxTarBytes {
			return nil, errors.New("missing or oversized app disk file")
		}
		if check {
			f, err := os.Open(p)
			if err != nil {
				return nil, err
			}
			_, err = o.check(ctx, f)
			if err = errors.Join(err, f.Close()); err != nil {
				return nil, err
			}
		}
	}
	return incoming, nil
}

// Capacity describes the separate PVC allocation that must succeed before activation.
func (o Owner) Capacity(ctx context.Context, projection string) (int64, error) {
	items, err := o.incoming(ctx, filepath.Join(projection, "app-disks"), false)
	if err != nil {
		return 0, err
	}
	var size int64
	for _, d := range items {
		size += int64(d.Gi) << 30
	}
	return size, nil
}
func (o Owner) stage(ctx context.Context, id, dir string, validate bool) error {
	incoming, err := o.incoming(ctx, dir, validate)
	if err != nil {
		return err
	}
	live, err := o.list(ctx, id)
	if err != nil {
		return err
	}
	old := map[string]Item{}
	for _, d := range live {
		old[d.App] = d
	}
	plan := []command{}
	for _, d := range incoming {
		cur, ok := old[d.App]
		if ok && d.Owner != cur.Owner {
			return errors.New("target disk belongs to a different owner")
		}
		plan = append(plan, command{id, d.App, d.Gi, "populate", cur.Anchor})
		delete(old, d.App)
	}
	for _, d := range old {
		plan = append(plan, command{id, d.App, d.Gi, "retire", d.Anchor})
	}
	if validate {
		return nil
	}
	slices.SortFunc(plan, func(a, b command) int { return strings.Compare(a.App, b.App) })
	// The full bounded plan is durable before a candidate PVC or reader can be created.
	p := filepath.Join(o.Journal, "disks-"+id)
	f, err := os.OpenFile(p+".tmp", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(plan)
	if err = errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	if err = os.Rename(p+".tmp", p); err != nil {
		return err
	}
	if err = syncDirectory(o.Journal); err != nil {
		return err
	}
	for _, c := range plan {
		if c.Mode == "populate" {
			f, err := os.Open(filepath.Join(dir, c.App+".tar"))
			if err != nil {
				return err
			}
			err = o.transfer(ctx, c, io.NopCloser(f), nil)
			if err = errors.Join(err, f.Close()); err != nil {
				return err
			}
		}
	}
	return nil
}
func syncDirectory(p string) error {
	f, err := os.Open(p)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}
func (o Owner) resolve(ctx context.Context, id, verb string) error {
	p := filepath.Join(o.Journal, "disks-"+id)
	f, err := os.Open(p)
	if errors.Is(err, os.ErrNotExist) {
		if e := os.Remove(p + ".tmp"); e != nil && !errors.Is(e, os.ErrNotExist) {
			return e
		}
		return syncDirectory(o.Journal)
	}
	if err != nil {
		return err
	}
	var plan []command
	err = strict(io.LimitReader(f, 1<<20), &plan)
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	for _, c := range plan {
		if c.ID != id || !uuid.MatchString(c.App) || (c.Mode != "populate" && c.Mode != "retire") {
			return errors.New("invalid disk recovery plan")
		}
		if err = o.control(ctx, verb, c, nil); err != nil {
			return err
		}
	}
	if err = os.Remove(p); err != nil {
		return err
	}
	return syncDirectory(o.Journal)
}
func (o Owner) Apply(ctx context.Context, verb, id, job string) (any, error) {
	if verb == "probe" {
		return nil, o.control(ctx, "probe", struct{}{}, nil)
	}
	if !txID.MatchString(id) {
		return nil, errors.New("invalid disk transaction")
	}
	switch verb {
	case "inspect":
		return o.inspect(ctx, id)
	case "commit", "abort":
		return nil, o.resolve(ctx, id, verb)
	}
	if !jobName.MatchString(job) {
		return nil, errors.New("invalid disk job")
	}
	projection := filepath.Join(o.Jobs, job, "projection")
	dir := filepath.Join(projection, "app-disks")
	switch verb {
	case "stage", "validate":
		return nil, o.stage(ctx, id, dir, verb == "validate")
	case "capture":
		return nil, o.capture(ctx, id, projection, dir)
	}
	return nil, errors.New("unknown disk operation")
}
