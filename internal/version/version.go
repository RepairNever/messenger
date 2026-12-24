// Package version identifies the server release independently of the wire protocol.
package version

import (
	_ "embed"
	"strings"
)

//go:embed VERSION
var lastBuild string

// Server is set by the release build with -ldflags "-X msgnr/internal/version.Server=x.y.z".
// Development runs and tests use the last successful build.
var Server string

func init() {
	if Server == "" {
		Server = strings.TrimSpace(lastBuild)
	}
}
