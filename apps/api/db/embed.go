// Package db carries the SQL this service ships with, so a binary can apply it
// with no repository on disk.
//
// The numbered migrations used to be applied by apps/api/apply-migrations.sh,
// which needs a checkout next to a compose project. The deployed boxes have
// neither: lf-deploy ships five whitelisted files and the runtime image carries
// binaries only. So the files that were meant to run on a box could not reach
// one, and every schema transform became an SSH session.
//
// An embed directive cannot reach outside its own directory, which is why this
// file lives beside migrations/ rather than in pkg/dbmigrate.
package db

import "embed"

// Migrations holds db/migrations/*.sql. pkg/dbmigrate reads it.
//
//go:embed migrations/*.sql
var Migrations embed.FS
