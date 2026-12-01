// Process adapter used only by the original disposable installation test.
package restore_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"

	"everything/backup/src/archive/codec"
	"everything/backup/src/restore/service"
)

// fixtureOperator invokes the local integration fixture using bounded JSON over stdin.
type fixtureOperator struct{ Program string }

type command struct {
	Directory string           `json:"directory,omitempty"`
	Key       string           `json:"recoveryKey,omitempty"`
	Inventory *codec.Inventory `json:"inventory,omitempty"`
	Revision  string           `json:"revision,omitempty"`
}

// limitedBuffer fails closed on oversized driver output, including output from a failed operation.
type limitedBuffer struct{ data bytes.Buffer }

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if b.data.Len()+len(p) > 16<<10 {
		return 0, errors.New("storage response too large")
	}
	return b.data.Write(p)
}
func (o fixtureOperator) run(ctx context.Context, verb string, in command, result any) error {
	if !filepath.IsAbs(o.Program) {
		return errors.New("an absolute deployment adapter is required")
	}
	body, err := json.Marshal(in)
	if err != nil {
		return err
	}
	defer clear(body)
	cmd := exec.CommandContext(ctx, o.Program, verb)
	cmd.Stdin = bytes.NewReader(body)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin"}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = 5 * time.Second
	var out limitedBuffer
	cmd.Stdout = &out
	cmd.Stderr = io.Discard
	if err = cmd.Run(); err != nil {
		return errors.New("storage adapter could not complete the operation")
	}
	if result != nil {
		d := json.NewDecoder(bytes.NewReader(out.data.Bytes()))
		d.DisallowUnknownFields()
		if d.Decode(result) != nil || d.Decode(new(any)) != io.EOF {
			return errors.New("invalid storage review")
		}
	}
	return nil
}
func (o fixtureOperator) Recover(ctx context.Context) error {
	return o.run(ctx, "recover", command{}, nil)
}
func (o fixtureOperator) Capture(ctx context.Context, p, k string) error {
	return o.run(ctx, "capture", command{Directory: p, Key: k}, nil)
}
func (o fixtureOperator) Prepare(ctx context.Context, p, k string, i codec.Inventory) (service.Review, error) {
	var r service.Review
	err := o.run(ctx, "prepare", command{Directory: p, Key: k, Inventory: &i}, &r)
	return r, err
}
func (o fixtureOperator) Replace(ctx context.Context, p, rev, key string) error {
	return o.run(ctx, "replace", command{Directory: p, Revision: rev, Key: key}, nil)
}
