package codec

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"io"
	"unicode"
	"unicode/utf8"
)

// Format 2 lets a person protect a backup with a password they choose. It does not change the
// archive: a fresh random root key protects an ordinary format 1 stream, exactly as a generated
// recovery key would, and the storage owners receive that root. The password only wraps the root.
//
//	offset  size  field
//	0       8     "EVRYBAK\x02"
//	8       1     password profile (1)
//	9       32    random password salt
//	41      48    AES-256-GCM(wrap key, zero nonce, root key, AAD = bytes 0–40 ‖ bytes 89–128)
//	89      40    the format 1 header ("EVRYBAK\x01" and its own random salt)
//	129     …     format 1 records, keyed by the root
//
// Profile 1 derives the wrap key as HKDF-SHA-256(PBKDF2-HMAC-SHA-256(password, salt, 2,000,000,
// 32), no salt, passwordWrapInfo). The profile fixes every parameter, so a file cannot ask for a
// different cost. Each wrap key encrypts exactly one root, which makes the zero nonce safe.
const passwordMagic = "EVRYBAK\x02"
const passwordProfile byte = 1
const PasswordIterations = 2_000_000
const passwordSaltSize = 32
const sealedRootSize = 32 + 16
const passwordPrefixSize = len(passwordMagic) + 1 + passwordSaltSize
const passwordHeaderSize = passwordPrefixSize + sealedRootSize
const passwordWrapInfo = "Everything backup password wrap v2"

// A backup password is 12 to 256 Unicode characters of valid UTF-8 without control characters.
// Callers send the NFC form; nothing is trimmed, truncated or otherwise rewritten here.
const MinPasswordCharacters = 12
const MaxPasswordCharacters = 256

var ErrPassword = errors.New("the backup password does not unlock this file, or its header is damaged")
var ErrPasswordRequired = errors.New("this backup is protected with a backup password")
var ErrRecoveryKeyRequired = errors.New("this backup is protected with a recovery key")

// ValidPassword reports whether password fits the profile's bounded password format.
func ValidPassword(password []byte) bool {
	if len(password) > utf8.UTFMax*MaxPasswordCharacters || !utf8.Valid(password) {
		return false
	}
	characters := 0
	for rest := password; len(rest) > 0; characters++ {
		r, size := utf8.DecodeRune(rest)
		if unicode.IsControl(r) {
			return false
		}
		rest = rest[size:]
	}
	return characters >= MinPasswordCharacters && characters <= MaxPasswordCharacters
}

// NewRootKey returns a fresh root key in the canonical 43-character form the owners expect.
func NewRootKey() (string, error) {
	var raw [32]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	defer clear(raw[:])
	return base64.RawURLEncoding.EncodeToString(raw[:]), nil
}

func wrapCipher(password, salt []byte) (cipher.AEAD, error) {
	stretched, err := pbkdf2.Key(sha256.New, string(password), salt, PasswordIterations, 32)
	if err != nil {
		return nil, err
	}
	defer clear(stretched)
	key, err := hkdf.Key(sha256.New, stretched, nil, passwordWrapInfo, 32)
	if err != nil {
		return nil, err
	}
	defer clear(key)
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// PasswordSeal holds one export's salt and wrap key, so the password itself can be discarded
// before capture starts. It seals exactly one root.
type PasswordSeal struct {
	prefix [passwordPrefixSize]byte
	aead   cipher.AEAD
}

// NewPasswordSeal derives a wrap key from password under a fresh random salt.
func NewPasswordSeal(password []byte) (*PasswordSeal, error) {
	if !ValidPassword(password) {
		return nil, errors.New("invalid backup password")
	}
	s := &PasswordSeal{}
	copy(s.prefix[:], passwordMagic)
	s.prefix[len(passwordMagic)] = passwordProfile
	if _, err := rand.Read(s.prefix[len(passwordMagic)+1:]); err != nil {
		return nil, err
	}
	var err error
	s.aead, err = wrapCipher(password, s.prefix[len(passwordMagic)+1:])
	return s, err
}

// ExportSealed writes format 2: the sealed root, then the format 1 archive of dir keyed by root.
func ExportSealed(ctx context.Context, dir string, dst io.Writer, root string, seal *PasswordSeal) (Inventory, error) {
	if seal == nil || seal.aead == nil {
		return Inventory{}, errors.New("the password seal was already used")
	}
	aead := seal.aead
	seal.aead = nil
	raw, err := base64.RawURLEncoding.Strict().DecodeString(root)
	if err != nil || len(raw) != 32 || len(root) != 43 {
		return Inventory{}, errors.New("invalid root key")
	}
	defer clear(raw)
	// The encoder writes its own header first; holding it lets the outer header commit to it.
	var inner bytes.Buffer
	enc, err := newEncoder(&inner, root)
	if err != nil {
		return Inventory{}, err
	}
	var nonce [12]byte
	aad := append(bytes.Clone(seal.prefix[:]), inner.Bytes()...)
	header := append(make([]byte, 0, passwordHeaderSize+headerSize), seal.prefix[:]...)
	header = aead.Seal(header, nonce[:], raw, aad)
	header = append(header, inner.Bytes()...)
	if _, err = dst.Write(header); err != nil {
		return Inventory{}, err
	}
	enc.dst = dst
	enc.stored += int64(passwordHeaderSize)
	inv, err := writeTar(ctx, dir, enc, stores[:])
	if err != nil {
		return Inventory{}, err
	}
	return inv, enc.finish()
}

// OpenPassword authenticates a format 2 header with password and returns the root key and the
// format 1 archive that follows it. Nothing is staged or sent to an owner before this succeeds.
func OpenPassword(src io.Reader, password []byte) (string, io.Reader, error) {
	var header [passwordHeaderSize + headerSize]byte
	if _, err := io.ReadFull(src, header[:len(passwordMagic)]); err != nil {
		return "", nil, ErrIntegrity
	}
	switch string(header[:len(passwordMagic)]) {
	case passwordMagic:
	case magic:
		return "", nil, ErrRecoveryKeyRequired
	default:
		return "", nil, ErrVersion
	}
	if _, err := io.ReadFull(src, header[len(passwordMagic):]); err != nil {
		return "", nil, ErrIntegrity
	}
	if header[len(passwordMagic)] != passwordProfile {
		return "", nil, ErrVersion
	}
	inner := header[passwordHeaderSize:]
	if string(inner[:len(magic)]) != magic {
		return "", nil, ErrIntegrity
	}
	if !ValidPassword(password) {
		return "", nil, ErrPassword
	}
	aead, err := wrapCipher(password, header[len(passwordMagic)+1:passwordPrefixSize])
	if err != nil {
		return "", nil, err
	}
	var nonce [12]byte
	aad := append(header[:passwordPrefixSize:passwordPrefixSize], inner...)
	raw, err := aead.Open(nil, nonce[:], header[passwordPrefixSize:passwordHeaderSize], aad)
	if err != nil || len(raw) != 32 {
		return "", nil, ErrPassword
	}
	defer clear(raw)
	return base64.RawURLEncoding.EncodeToString(raw), io.MultiReader(bytes.NewReader(bytes.Clone(inner)), src), nil
}
