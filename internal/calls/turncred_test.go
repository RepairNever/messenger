package calls

import (
	"crypto/sha256"
	"strconv"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/jxskiss/base62"
	"github.com/stretchr/testify/require"
)

// Check the fields LiveKit parses and recompute the password from the wire.
func checkTURNCredentials(t *testing.T, username, password, key, secret, principal string) int64 {
	t.Helper()
	raw, err := base62.DecodeString(username)
	require.NoError(t, err)
	parts := strings.Split(string(raw), "|")
	require.Len(t, parts, 3)
	require.Equal(t, key, parts[0])
	require.Equal(t, principal, parts[1])
	expiry, err := strconv.ParseInt(parts[2], 10, 64)
	require.NoError(t, err)
	digest := sha256.Sum256([]byte(secret + "|" + parts[1] + "|" + parts[2]))
	require.True(t, password == base62.EncodeToString(digest[:]), "TURN password mismatch")
	return expiry
}

func TestMintTURNCredentialsRoundTrip(t *testing.T) {
	const key, secret = "test-key", "test-secret"
	username, password, expiry, err := MintTURNCredentials(key, secret, "room", "alice", 100)
	require.NoError(t, err)
	require.InDelta(t, time.Now().Unix()+300, expiry, 2)
	require.Equal(t, expiry, checkTURNCredentials(t, username, password, key, secret, turnPrincipal(key, "room", "alice")))
}

func TestMintTURNCredentialsGolden(t *testing.T) {
	// synctest starts at 2000-01-01 00:00 UTC. "room|é" is seven bytes.
	synctest.Test(t, func(t *testing.T) {
		username, password, expiry, err := MintTURNCredentials("test-key", "test-secret", "room|é", "user:42", 3600)
		require.NoError(t, err)
		require.Equal(t, int64(946688400), expiry)
		const wantUsername = "wADN4gjN2QTO8ZzZTRkRIJkWBJEa6p3MW5mTOdmeyxosmatkqzswYamocSJzozJaWaIlmRGelXZr1CdzVGd"
		const wantPassword = "7tVGy6e3QvnS3cwe9EItGFrV73QZekJpC2eHPUA9DzTD"
		require.True(t, username == wantUsername, "TURN username format changed")
		require.True(t, password == wantPassword, "TURN password format changed")
	})
}

func TestClampTTL(t *testing.T) {
	for _, tt := range []struct{ ttl, want int }{
		{-1, 300}, {0, 300}, {100, 300}, {300, 300},
		{3600, 3600}, {86400, 86400}, {100000, 86400},
	} {
		require.Equal(t, tt.want, clampTTL(tt.ttl), "ttl=%d", tt.ttl)
	}
}

func TestTURNCredentialsScopedToRoomAndIdentity(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		mint := func(room, identity string) string {
			t.Helper()
			_, password, _, err := MintTURNCredentials("key", "secret", room, identity, 3600)
			require.NoError(t, err)
			return password
		}
		principal := turnPrincipal("key", "room", "alice")
		password := mint("room", "alice")
		require.NotEqual(t, principal, turnPrincipal("key", "room", "bob"))
		require.NotEqual(t, principal, turnPrincipal("key", "other", "alice"))
		require.True(t, password != mint("room", "bob"))
		require.True(t, password != mint("other", "alice"))
	})
}

func TestMintTURNCredentialsRejectsInvalidKeys(t *testing.T) {
	for _, tt := range []struct{ key, secret string }{
		{"", "secret"}, {"key", ""}, {"invalid|key", "secret"},
	} {
		username, password, expiry, err := MintTURNCredentials(tt.key, tt.secret, "room", "alice", 3600)
		require.Error(t, err)
		require.Empty(t, username)
		require.Empty(t, password)
		require.Zero(t, expiry)
	}
}
