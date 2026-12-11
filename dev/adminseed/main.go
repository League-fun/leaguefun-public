// adminseed prints an argon2id PHC hash for a password, byte-compatible with
// apps/api's pkg/adminauth.HashPassword (same params, same encoding).
// Used by dev/up.sh to seed a known-credential local admin. Dev only.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"os"

	"golang.org/x/crypto/argon2"
)

// Mirrors apps/api/pkg/adminauth/password.go.
const (
	argonTime    = 1
	argonMemory  = 64 * 1024
	argonThreads = 4
	argonKeyLen  = 32
	argonSaltLen = 16
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: adminseed <password>")
		os.Exit(2)
	}
	salt := make([]byte, argonSaltLen)
	if _, err := rand.Read(salt); err != nil {
		fmt.Fprintln(os.Stderr, "salt:", err)
		os.Exit(1)
	}
	key := argon2.IDKey([]byte(os.Args[1]), salt, argonTime, argonMemory, argonThreads, argonKeyLen)
	fmt.Printf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s\n",
		argon2.Version, argonMemory, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(key),
	)
}
