package codec

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
)

// Version one uses a 256-bit recovery key, a per-export HKDF salt and independent, ordered
// AES-256-GCM records. The last, empty, authenticated record commits to the end of the stream.
const magic = "EVRYBAK\x01"
const headerSize = len(magic) + 32
const MaxArchiveBytes int64 = 64 << 30
const maxFrame = BlockSize + BlockSize/128 + 256

var ErrVersion = errors.New("unsupported Everything backup version")
var ErrIntegrity = errors.New("the backup is incomplete, damaged, or uses a different recovery key")

type envelope struct {
	header  [headerSize]byte
	aead    cipher.AEAD
	counter uint64
	stored  int64
}

func (e *envelope) init(key string) error {
	raw, err := base64.RawURLEncoding.Strict().DecodeString(key)
	if err != nil || len(raw) != 32 || len(key) != 43 {
		return errors.New("enter a 256-bit recovery key")
	}
	defer clear(raw)
	subkey, err := hkdf.Key(sha256.New, raw, e.header[len(magic):], "Everything portable backup v1", 32)
	if err != nil {
		return err
	}
	defer clear(subkey)
	block, err := aes.NewCipher(subkey)
	if err != nil {
		return err
	}
	e.aead, err = cipher.NewGCM(block)
	e.stored = int64(headerSize)
	return err
}

// Coordinates bind the record's version, salt, ordinal, expanded size and wire length.
func (e *envelope) coordinates(sizes []byte) ([]byte, []byte) {
	var nonce [12]byte
	binary.BigEndian.PutUint64(nonce[4:], e.counter)
	aad := make([]byte, 0, headerSize+12+8)
	aad = append(aad, e.header[:]...)
	aad = append(aad, nonce[:]...)
	return nonce[:], append(aad, sizes...)
}

type encoder struct {
	envelope
	dst io.Writer
	buf []byte
}

func newEncoder(dst io.Writer, key string) (*encoder, error) {
	w := &encoder{dst: dst, buf: make([]byte, 0, BlockSize)}
	copy(w.header[:], magic)
	if _, err := rand.Read(w.header[len(magic):]); err != nil {
		return nil, err
	}
	if err := w.init(key); err != nil {
		return nil, err
	}
	if _, err := dst.Write(w.header[:]); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *encoder) Write(p []byte) (int, error) {
	total := len(p)
	for len(p) > 0 {
		n := min(BlockSize-len(w.buf), len(p))
		w.buf = append(w.buf, p[:n]...)
		p = p[n:]
		if len(w.buf) == BlockSize {
			if err := w.frame(); err != nil {
				return 0, err
			}
		}
	}
	return total, nil
}

func (w *encoder) frame() error {
	var payload []byte
	var err error
	if len(w.buf) > 0 {
		payload, err = Compress(w.buf, 22)
		if err != nil {
			return err
		}
	}
	var sizes [8]byte
	binary.BigEndian.PutUint32(sizes[:4], uint32(len(w.buf)))
	binary.BigEndian.PutUint32(sizes[4:], uint32(len(payload)+w.aead.Overhead()))
	nonce, aad := w.coordinates(sizes[:])
	sealed := w.aead.Seal(payload[:0], nonce, payload, aad)
	w.stored += int64(len(sizes) + len(sealed))
	if w.stored > MaxArchiveBytes {
		return errors.New("compressed backup exceeds the size limit")
	}
	if _, err = w.dst.Write(sizes[:]); err != nil {
		return err
	}
	if _, err = w.dst.Write(sealed); err != nil {
		return err
	}
	w.counter++
	w.buf = w.buf[:0]
	return nil
}

func (w *encoder) finish() error {
	if len(w.buf) > 0 {
		if err := w.frame(); err != nil {
			return err
		}
	}
	return w.frame()
}

type decoder struct {
	envelope
	src        io.Reader
	plain      *bytes.Reader
	done       bool
	expanded   int64
	shortFrame bool
}

func newDecoder(src io.Reader, key string) (*decoder, error) {
	r := &decoder{src: src, plain: bytes.NewReader(nil)}
	if _, err := io.ReadFull(src, r.header[:]); err != nil {
		return nil, ErrIntegrity
	}
	if string(r.header[:len(magic)]) == passwordMagic {
		return nil, ErrPasswordRequired
	}
	if string(r.header[:len(magic)]) != magic {
		return nil, ErrVersion
	}
	if err := r.init(key); err != nil {
		return nil, err
	}
	return r, nil
}

func (r *decoder) Read(p []byte) (int, error) {
	if r.plain.Len() > 0 {
		return r.plain.Read(p)
	}
	if r.done {
		return 0, io.EOF
	}
	var sizes [8]byte
	if _, err := io.ReadFull(r.src, sizes[:]); err != nil {
		return 0, ErrIntegrity
	}
	size := int(binary.BigEndian.Uint32(sizes[:4]))
	length := int(binary.BigEndian.Uint32(sizes[4:]))
	r.stored += int64(8 + length)
	r.expanded += int64(size)
	if (r.shortFrame && size != 0) || r.counter > uint64(MaxTarBytes/BlockSize)+1 || size > BlockSize || length < r.aead.Overhead() || length > maxFrame || r.stored > MaxArchiveBytes || r.expanded > MaxTarBytes {
		return 0, ErrIntegrity
	}
	sealed := make([]byte, length)
	if _, err := io.ReadFull(r.src, sealed); err != nil {
		return 0, ErrIntegrity
	}
	nonce, aad := r.coordinates(sizes[:])
	data, err := r.aead.Open(sealed[:0], nonce, sealed, aad)
	if err != nil {
		return 0, ErrIntegrity
	}
	r.counter++
	if size == 0 {
		var extra [1]byte
		if n, err := io.ReadFull(r.src, extra[:]); len(data) != 0 || n != 0 || err != io.EOF {
			return 0, ErrIntegrity
		}
		r.done = true
		return 0, io.EOF
	}
	r.shortFrame = size < BlockSize
	plain, err := decompress(data, size)
	if err != nil {
		return 0, err
	}
	r.plain.Reset(plain)
	return r.plain.Read(p)
}
