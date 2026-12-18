package calls

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/jxskiss/base62"
)

// Each join gets an hour to allocate, including time for a parked client to reconnect.
const turnCredTTLSeconds = 3600

// MintTURNCredentials implements LiveKit's embedded TURN format (pkg/service/turn.go).
// Expiry gates the initial Allocate. Existing allocations can refresh afterwards.
func MintTURNCredentials(apiKey, apiSecret, room, identity string, ttlSeconds int) (username, password string, expiryUnix int64, err error) {
	if strings.TrimSpace(apiKey) == "" || strings.TrimSpace(apiSecret) == "" || strings.Contains(apiKey, "|") {
		return "", "", 0, errors.New("invalid LiveKit credentials for TURN")
	}

	expiryUnix = time.Now().Unix() + int64(clampTTL(ttlSeconds))
	suffix := "|" + turnPrincipal(apiKey, room, identity) + "|" + strconv.FormatInt(expiryUnix, 10)
	username = base62.EncodeToString([]byte(apiKey + suffix))
	digest := sha256.Sum256([]byte(apiSecret + suffix))
	password = base62.EncodeToString(digest[:])
	return username, password, expiryUnix, nil
}

// turnPrincipal matches LiveKit's turnQuotaPrincipal, including byte lengths.
func turnPrincipal(apiKey, room, identity string) string {
	input := fmt.Appendf(nil, "%d:%s%d:%s%d:%s", len(apiKey), apiKey, len(room), room, len(identity), identity)
	digest := sha256.Sum256(input)
	return base62.EncodeToString(digest[:])
}

func clampTTL(ttlSeconds int) int {
	return min(max(ttlSeconds, 300), 86400)
}
