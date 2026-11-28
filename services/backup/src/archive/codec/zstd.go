// Package codec reads and writes Everything's portable, authenticated backup format.
package codec

/*
#cgo LDFLAGS: -lzstd
#include <zstd.h>
*/
import "C"

import (
	"errors"
	"unsafe"
)

// BlockSize caps each independent Zstandard dictionary and the plaintext of one AEAD record.
const BlockSize = 4 << 20

// Compress uses a single worker and a known source size. Independent frames bound both
// encoder and decoder memory regardless of the number or size of archived files.
func Compress(input []byte, level int) ([]byte, error) {
	if len(input) == 0 || len(input) > BlockSize {
		return nil, errors.New("invalid compression block")
	}
	buf := make([]byte, C.ZSTD_compressBound(C.size_t(len(input))))
	n := C.ZSTD_compress(unsafe.Pointer(&buf[0]), C.size_t(len(buf)), unsafe.Pointer(&input[0]), C.size_t(len(input)), C.int(level))
	if C.ZSTD_isError(n) != 0 {
		return nil, errors.New("backup compression failed")
	}
	return buf[:n], nil
}

// decompress checks the single frame's advertised size before allocating output.
func decompress(input []byte, size int) ([]byte, error) {
	if len(input) == 0 || size < 1 || size > BlockSize {
		return nil, errors.New("invalid compressed block")
	}
	p := unsafe.Pointer(&input[0])
	if C.ZSTD_getFrameContentSize(p, C.size_t(len(input))) != C.ulonglong(size) ||
		C.ZSTD_findFrameCompressedSize(p, C.size_t(len(input))) != C.size_t(len(input)) {
		return nil, errors.New("invalid backup frame")
	}
	out := make([]byte, size)
	n := C.ZSTD_decompress(unsafe.Pointer(&out[0]), C.size_t(size), p, C.size_t(len(input)))
	if n != C.size_t(size) {
		return nil, errors.New("backup decompression failed")
	}
	return out, nil
}
