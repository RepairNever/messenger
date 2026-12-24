package ws

import (
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gobwas/ws"
	"github.com/gobwas/ws/wsutil"
	"github.com/stretchr/testify/require"
	"google.golang.org/protobuf/proto"

	packetspb "msgnr/internal/gen/proto"
	"msgnr/internal/version"
)

func TestServerHelloReportsServerVersion(t *testing.T) {
	ts := httptest.NewServer(newTestServer(nil).Handler())
	defer ts.Close()
	conn, _, _, err := ws.Dialer{Timeout: 5 * time.Second}.Dial(
		t.Context(), "ws://"+strings.TrimPrefix(ts.URL, "http://")+"/ws")
	require.NoError(t, err)
	defer conn.Close()
	require.NoError(t, conn.SetDeadline(time.Now().Add(5*time.Second)))

	request, err := proto.Marshal(&packetspb.Envelope{
		ProtocolVersion: protocolVersion,
		Payload: &packetspb.Envelope_ClientHello{
			ClientHello: &packetspb.ClientHello{Client: "msgnr-web", ClientVersion: "3.2.1"},
		},
	})
	require.NoError(t, err)
	require.NoError(t, wsutil.WriteClientBinary(conn, request))

	data, err := wsutil.ReadServerBinary(conn)
	require.NoError(t, err)
	var response packetspb.Envelope
	require.NoError(t, proto.Unmarshal(data, &response))
	hello := response.GetServerHello()
	require.NotNil(t, hello)
	require.Equal(t, protocolVersion, hello.GetProtocolVersion())
	require.NotEmpty(t, hello.GetServerVersion())
	require.Equal(t, version.Server, hello.GetServerVersion())
}
