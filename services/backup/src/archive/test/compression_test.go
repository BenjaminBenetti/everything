package archive_test

import (
	"fmt"
	"math/rand"
	"strings"
	"syscall"
	"testing"
	"time"

	"everything/backup/src/archive/codec"
)

// A reproducible mixture of row-like text and binary bytes measures the level decision separately
// from encryption and network time. Report process high-water RSS, including the native library.
func TestCompressionTradeoff(t *testing.T) {
	random := rand.New(rand.NewSource(27))
	var rows strings.Builder
	for i := 0; rows.Len() < 2<<20; i++ {
		fmt.Fprintf(&rows, "{\"subject\":%d,\"message\":%d,\"body\":\"fixture conversation %d, recurring context %d\",\"status\":\"ready\"}\n", i%17, i, random.Intn(200), i%83)
	}
	input := []byte(rows.String())
	binary := make([]byte, 512<<10)
	random.Read(binary)
	input = append(input, binary...)
	for _, level := range []int{3, 19, 22} {
		start := time.Now()
		out, err := codec.Compress(input, level)
		if err != nil {
			t.Fatal(err)
		}
		var usage syscall.Rusage
		if err = syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
			t.Fatal(err)
		}
		t.Logf("level=%d raw=%d compressed=%d elapsed_ms=%d process_highwater_KiB=%d", level, len(input), len(out), time.Since(start).Milliseconds(), usage.Maxrss)
	}
}
