package errtrack

// release is the Sentry release of this binary: the commit SHA it was built
// from. apps/api/Dockerfile sets it with `-ldflags -X`. Keep it a
// package-level string with no initializer: -X sets nothing for a variable
// that an expression initializes. release_test.go holds the Dockerfile and
// the deploy workflow to this name.
var release string
