package adapter

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"everything/backup/src/volume/model"
	"io"
	"os"
)

// Read decodes bounded PostgreSQL row frames from a private, authenticated job projection.
func Read[T any](ctx context.Context, file string, visit func(T) error) error {
	f, err := os.Open(file)
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReader(f)
	for n := 0; ; n++ {
		if err = ctx.Err(); err != nil {
			return err
		}
		var size uint32
		if err = binary.Read(r, binary.BigEndian, &size); err == io.EOF {
			return nil
		}
		if err != nil || size == 0 || size > 16<<20 || n >= model.MaxEntries {
			return errors.New("invalid artifact catalog frame")
		}
		data := make([]byte, size)
		if _, err = io.ReadFull(r, data); err != nil {
			return err
		}
		var item T
		if err = json.Unmarshal(data, &item); err != nil {
			return err
		}
		if err = visit(item); err != nil {
			return err
		}
	}
}
