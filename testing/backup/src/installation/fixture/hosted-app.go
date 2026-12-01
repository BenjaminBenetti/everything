// A statically linked fixture app reads the file on the mounted app disk. Its expected local
// build digest is checked before the test executes a binary pulled from the restored registry.
package main

import (
	"fmt"
	"os"
)

func main() {
	name := "/data/user.txt"
	if len(os.Args) == 2 {
		name = os.Args[1]
	}
	data, err := os.ReadFile(name)
	if err != nil {
		os.Exit(1)
	}
	fmt.Print(string(data))
}
