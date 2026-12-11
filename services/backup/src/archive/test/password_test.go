package archive_test

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/pbkdf2"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"everything/backup/src/archive/codec"
)

// Public synthetic test vectors. They protect only the synthetic fixtures in testdata.
const fixturePassword = "Format 2 fixture: public synthetic password — café 🌧"
const unicodePassword = "  Hütte am See — 雨の日 🌧 nine  "

// A key-shaped password must still be treated as a password: it is never decoded as a key.
const keyShapedPassword = "Pw7_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaA"

func populated(t *testing.T) string {
	t.Helper()
	p := projection(t)
	dir := filepath.Join(p, "workspaces", "shared")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "café plan.md"), []byte("synthetic password fixture note\n"), 0600); err != nil {
		t.Fatal(err)
	}
	return p
}

func exportWithPassword(t *testing.T, p, password string) ([]byte, string, codec.Inventory) {
	t.Helper()
	seal, err := codec.NewPasswordSeal([]byte(password))
	if err != nil {
		t.Fatal(err)
	}
	root, err := codec.NewRootKey()
	if err != nil {
		t.Fatal(err)
	}
	var file bytes.Buffer
	inv, err := codec.ExportSealed(t.Context(), p, &file, root, seal)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = codec.ExportSealed(t.Context(), p, io.Discard, root, seal); err == nil {
		t.Fatal("a seal wrapped a second root under the same nonce")
	}
	return file.Bytes(), root, inv
}

func extractWithPassword(t *testing.T, file []byte, password string) (codec.Inventory, string, string, error) {
	t.Helper()
	stage := filepath.Join(t.TempDir(), "stage")
	root, inner, err := codec.OpenPassword(bytes.NewReader(file), []byte(password))
	if err != nil {
		return codec.Inventory{}, "", stage, err
	}
	inv, err := codec.Extract(t.Context(), inner, stage, root)
	return inv, root, stage, err
}

func TestPasswordRoundTripWithUnicodeAndSpaces(t *testing.T) {
	p := populated(t)
	file, root, inv := exportWithPassword(t, p, unicodePassword)
	if string(file[:8]) != "EVRYBAK\x02" || file[8] != 1 || string(file[89:97]) != "EVRYBAK\x01" {
		t.Fatal("unexpected format 2 layout")
	}
	if bytes.Contains(file, []byte("synthetic password fixture")) || bytes.Contains(file, []byte(unicodePassword)) || bytes.Contains(file, []byte(root)) {
		t.Fatal("plaintext, password or root in output")
	}
	got, unlocked, stage, err := extractWithPassword(t, file, unicodePassword)
	if err != nil || unlocked != root || got.SHA256 != inv.SHA256 || got.Version != 1 {
		t.Fatalf("round trip: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(stage, "workspaces", "shared", "café plan.md"))
	if err != nil || string(data) != "synthetic password fixture note\n" {
		t.Fatal("restored file differs")
	}
	// Spaces are part of the password. Nothing is trimmed.
	if _, _, _, err = extractWithPassword(t, file, strings.TrimSpace(unicodePassword)); !errors.Is(err, codec.ErrPassword) {
		t.Fatalf("trimmed password: %v", err)
	}
}

func TestKeyShapedPasswordIsNeverAKey(t *testing.T) {
	if raw, err := base64.RawURLEncoding.Strict().DecodeString(keyShapedPassword); err != nil || len(raw) != 32 {
		t.Fatal("the test password must look exactly like a recovery key")
	}
	p := populated(t)
	file, root, _ := exportWithPassword(t, p, keyShapedPassword)
	if root == keyShapedPassword {
		t.Fatal("the password became the root key")
	}
	stage := filepath.Join(t.TempDir(), "stage")
	if _, err := codec.Extract(t.Context(), bytes.NewReader(file), stage, keyShapedPassword); !errors.Is(err, codec.ErrPasswordRequired) {
		t.Fatalf("format 2 opened as a recovery key: %v", err)
	}
	if _, err := os.Lstat(stage); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("staging created for the wrong credential")
	}
	if _, unlocked, _, err := extractWithPassword(t, file, keyShapedPassword); err != nil || unlocked != root {
		t.Fatalf("key-shaped password: %v", err)
	}
}

func TestRepeatedPasswordExportsDiffer(t *testing.T) {
	p := populated(t)
	a, rootA, _ := exportWithPassword(t, p, fixturePassword)
	b, rootB, _ := exportWithPassword(t, p, fixturePassword)
	if rootA == rootB {
		t.Fatal("roots repeated")
	}
	for _, field := range []struct {
		name     string
		from, to int
	}{{"password salt", 9, 41}, {"sealed root", 41, 89}, {"format 1 salt", 97, 129}} {
		if bytes.Equal(a[field.from:field.to], b[field.from:field.to]) {
			t.Fatalf("%s repeated", field.name)
		}
	}
}

func TestPasswordFailuresStageNothing(t *testing.T) {
	p := populated(t)
	file, _, _ := exportWithPassword(t, p, fixturePassword)
	nfd := strings.Replace(fixturePassword, "é", "é", 1)
	cases := []struct {
		name     string
		password string
		change   func([]byte) []byte
		want     error
	}{
		{"wrong password", fixturePassword[:len(fixturePassword)-1] + "x", nil, codec.ErrPassword},
		// Bytes are exact. Settings and the gateway send NFC so equivalent input matches.
		{"decomposed password", nfd, nil, codec.ErrPassword},
		{"newer format", fixturePassword, func(b []byte) []byte { b[7] = 3; return b }, codec.ErrVersion},
		{"unknown profile", fixturePassword, func(b []byte) []byte { b[8] = 2; return b }, codec.ErrVersion},
		{"salt", fixturePassword, func(b []byte) []byte { b[20] ^= 1; return b }, codec.ErrPassword},
		{"sealed root", fixturePassword, func(b []byte) []byte { b[50] ^= 1; return b }, codec.ErrPassword},
		{"tag", fixturePassword, func(b []byte) []byte { b[88] ^= 1; return b }, codec.ErrPassword},
		{"inner format", fixturePassword, func(b []byte) []byte { b[96] = 2; return b }, codec.ErrIntegrity},
		{"inner salt", fixturePassword, func(b []byte) []byte { b[110] ^= 1; return b }, codec.ErrPassword},
		{"truncated header", fixturePassword, func(b []byte) []byte { return b[:100] }, codec.ErrIntegrity},
		{"body", fixturePassword, func(b []byte) []byte { b[len(b)-20] ^= 1; return b }, codec.ErrIntegrity},
		{"trailing", fixturePassword, func(b []byte) []byte { return append(b, 0) }, codec.ErrIntegrity},
		{"truncated body", fixturePassword, func(b []byte) []byte { return b[:len(b)-1] }, codec.ErrIntegrity},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			raw := bytes.Clone(file)
			if c.change != nil {
				raw = c.change(raw)
			}
			_, _, stage, err := extractWithPassword(t, raw, c.password)
			if !errors.Is(err, c.want) {
				t.Fatalf("got %v, want %v", err, c.want)
			}
			if _, err := os.Lstat(stage); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("staging survived")
			}
		})
	}
}

func TestPasswordFormatBounds(t *testing.T) {
	for _, c := range []struct {
		name     string
		password string
		valid    bool
	}{
		{"11 characters", strings.Repeat("a", 11), false},
		{"12 characters", strings.Repeat("a", 12), true},
		{"12 multibyte characters", strings.Repeat("é", 12), true},
		{"256 four-byte characters", strings.Repeat("🌧", 256), true},
		{"257 characters", strings.Repeat("a", 257), false},
		{"key-shaped", keyShapedPassword, true},
		{"spaces kept", unicodePassword, true},
		{"joined emoji", "family 👩‍👩‍👧 trip", true},
		{"newline", "twelve chars\nplus", false},
		{"tab", "twelve chars\tplus", false},
		{"delete", "twelve chars\x7fplus", false},
		{"C1 control", "twelve chars\u0085plus", false},
		{"invalid UTF-8", "twelve chars \xff plus", false},
		{"encoded surrogate", "twelve chars \xed\xa0\x80 plus", false},
	} {
		if codec.ValidPassword([]byte(c.password)) != c.valid {
			t.Errorf("%s: want valid=%t", c.name, c.valid)
		}
	}
	if _, err := codec.NewPasswordSeal([]byte("too short")); err == nil {
		t.Fatal("sealed with an invalid password")
	}
}

// The frozen file was written by the unmodified v0.20.1 codec (see testdata/README.md).
func TestFrozenFormat1FromV0201(t *testing.T) {
	file, err := os.ReadFile(filepath.Join("testdata", "format1-v0.20.1.evb"))
	if err != nil {
		t.Fatal(err)
	}
	if sum := sha256.Sum256(file); hex.EncodeToString(sum[:]) != "3efc534f4d3f5e0c0c3b371663aa36011dca1cce5b98adbcbd3fddc25cf15139" {
		t.Fatal("the frozen fixture changed")
	}
	label := sha256.Sum256([]byte("Everything v0.20.1 format 1 fixture key: public synthetic test vector"))
	key := base64.RawURLEncoding.EncodeToString(label[:])
	stage := filepath.Join(t.TempDir(), "stage")
	inv, err := codec.Extract(t.Context(), bytes.NewReader(file), stage, key)
	if err != nil || inv.Version != 1 || inv.SHA256 != "5b6dcb37c6815a2809cb57f83370dd7884efb6a436a298df4abe6155773674f1" || inv.Stores["workspaces"].Files != 2 {
		t.Fatalf("legacy archive: %v", err)
	}
	note, err := os.ReadFile(filepath.Join(stage, "workspaces", "shared", "notes", "café plan.md"))
	if err != nil || string(note) != "Synthetic fixture note.\n" {
		t.Fatal("legacy content differs")
	}
	if info, err := os.Stat(filepath.Join(stage, "workspaces", "shared", "notes", "tool.sh")); err != nil || info.Mode().Perm() != 0750 {
		t.Fatal("legacy mode differs")
	}
	// A format 1 file never falls back to a password, even one equal to its key.
	for _, password := range []string{fixturePassword, key} {
		if _, _, err := codec.OpenPassword(bytes.NewReader(file), []byte(password)); !errors.Is(err, codec.ErrRecoveryKeyRequired) {
			t.Fatalf("format 1 opened with a password: %v", err)
		}
	}
}

// The frozen format 2 file pins the layout this release writes (see testdata/README.md).
func TestFrozenFormat2(t *testing.T) {
	file, err := os.ReadFile(filepath.Join("testdata", "format2-password.evb"))
	if err != nil {
		t.Fatal(err)
	}
	var want struct {
		SHA256    string `json:"fileSHA256"`
		Inventory string `json:"inventorySHA256"`
	}
	data, err := os.ReadFile(filepath.Join("testdata", "format2-password.json"))
	if err != nil || json.Unmarshal(data, &want) != nil {
		t.Fatal("fixture description")
	}
	if sum := sha256.Sum256(file); hex.EncodeToString(sum[:]) != want.SHA256 {
		t.Fatal("the frozen fixture changed")
	}
	inv, root, stage, err := extractWithPassword(t, file, fixturePassword)
	if err != nil || inv.SHA256 != want.Inventory {
		t.Fatalf("format 2 fixture: %v", err)
	}
	if note, err := os.ReadFile(filepath.Join(stage, "workspaces", "shared", "notes", "café plan.md")); err != nil || string(note) != "Synthetic fixture note.\n" {
		t.Fatal("format 2 content differs")
	}
	if independent := independentRoot(t, file, fixturePassword); independent != root {
		t.Fatal("the independent decoder disagrees")
	}
	if _, err := codec.Extract(t.Context(), bytes.NewReader(file), filepath.Join(t.TempDir(), "s"), root); !errors.Is(err, codec.ErrPasswordRequired) {
		t.Fatal("format 2 opened with its own root as a recovery key")
	}
}

// independentRoot follows deployment/documentation/backup.md with standard primitives only. It
// unwraps the root, then authenticates every format 1 record up to the final empty record.
func independentRoot(t *testing.T, file []byte, password string) string {
	t.Helper()
	if len(file) < 129 || string(file[:8]) != "EVRYBAK\x02" || file[8] != 1 || string(file[89:97]) != "EVRYBAK\x01" {
		t.Fatal("layout")
	}
	stretched, err := pbkdf2.Key(sha256.New, password, file[9:41], 2_000_000, 32)
	if err != nil {
		t.Fatal(err)
	}
	wrap, err := hkdf.Key(sha256.New, stretched, nil, "Everything backup password wrap v2", 32)
	if err != nil {
		t.Fatal(err)
	}
	open := func(key, nonce, sealed, aad []byte) []byte {
		block, err := aes.NewCipher(key)
		if err != nil {
			t.Fatal(err)
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			t.Fatal(err)
		}
		plain, err := aead.Open(nil, nonce, sealed, aad)
		if err != nil {
			t.Fatal("independent authentication failed")
		}
		return plain
	}
	aad := append(bytes.Clone(file[:41]), file[89:129]...)
	root := open(wrap, make([]byte, 12), file[41:89], aad)
	content, err := hkdf.Key(sha256.New, root, file[97:129], "Everything portable backup v1", 32)
	if err != nil {
		t.Fatal(err)
	}
	rest := file[129:]
	for counter := uint64(0); ; counter++ {
		if len(rest) < 8 {
			t.Fatal("missing end record")
		}
		sizes := rest[:8]
		length := int(binary.BigEndian.Uint32(sizes[4:]))
		nonce := make([]byte, 12)
		binary.BigEndian.PutUint64(nonce[4:], counter)
		recordAAD := append(append(bytes.Clone(file[89:129]), nonce...), sizes...)
		plain := open(content, nonce, rest[8:8+length], recordAAD)
		rest = rest[8+length:]
		if binary.BigEndian.Uint32(sizes[:4]) == 0 {
			if len(plain) != 0 || len(rest) != 0 {
				t.Fatal("data after the end record")
			}
			return base64.RawURLEncoding.EncodeToString(root)
		}
	}
}
