//go:build !windows

package version

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestServerBuildVersions(t *testing.T) {
	// Exercise the release targets in isolation without generating SQL or protobufs.
	dir := t.TempDir()
	write := func(name, data string) {
		t.Helper()
		path := filepath.Join(dir, name)
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0755))
		require.NoError(t, os.WriteFile(path, []byte(data), 0644))
	}
	for _, file := range []string{"Makefile", "scripts/build-server.sh", "internal/version/version.go"} {
		data, err := os.ReadFile(filepath.Join("../..", file))
		require.NoError(t, err)
		write(file, string(data))
	}
	write("internal/version/VERSION", "2.4.9\n")
	write("go.mod", "module msgnr\n\ngo 1.24\n")
	write("cmd/server/main.go", `package main
import "msgnr/internal/version"
func main() { print(version.Server) }`)
	build := func(target string) error {
		t.Helper()
		cmd := exec.Command("make", "-o", "proto", "-o", "sqlc", target)
		cmd.Dir = dir
		out, err := cmd.CombinedOutput()
		t.Logf("%s", out)
		return err
	}
	checkVersion := func(want string) {
		t.Helper()
		v, err := os.ReadFile(filepath.Join(dir, "internal/version/VERSION"))
		require.NoError(t, err)
		require.Equal(t, want+"\n", string(v))
	}

	require.NoError(t, build("build"))
	checkVersion("2.4.10")
	out, err := exec.Command(filepath.Join(dir, "server")).CombinedOutput()
	require.NoError(t, err)
	require.Equal(t, "2.4.10", string(out))
	require.NoError(t, build("build-linux"))
	checkVersion("2.4.11")

	cmd := exec.Command("go", "run", "./cmd/server")
	cmd.Dir = dir
	out, err = cmd.CombinedOutput()
	require.NoError(t, err)
	require.Equal(t, "2.4.11", string(out))

	write("cmd/server/main.go", "broken")
	require.Error(t, build("build"))
	checkVersion("2.4.11")
}
