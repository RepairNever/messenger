//go:build integration

package chat

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.uber.org/zap"

	"msgnr/internal/auth"
	"msgnr/internal/config"
	"msgnr/internal/events"
	"msgnr/internal/testdb"
)

func TestIntegration_Handler_ForwardTargetsAndEncryptedDestination(t *testing.T) {
	pool, _ := testdb.New(t)
	ctx := context.Background()
	svc := NewService(pool, events.NewStore(pool))
	h := NewHandler(svc, nil, &config.Config{})
	h.log = zap.NewNop()

	actor := seedReactionTestUser(t, ctx, pool, "Alice")
	peer := seedReactionTestUser(t, ctx, pool, "Bob")
	principal := auth.Principal{UserID: actor}
	_, err := pool.Exec(ctx, `UPDATE users SET avatar_url = '/avatars/' || display_name || '.png'
		WHERE id IN ($1, $2)`, actor, peer)
	require.NoError(t, err)
	channelID := seedReactionTestChannel(t, ctx, pool, actor, "General")
	addReactionMember(t, ctx, pool, channelID, actor)
	self, err := svc.CreateOrOpenDirectMessage(ctx, actor, actor)
	require.NoError(t, err)
	regular, err := svc.CreateOrOpenDirectMessage(ctx, actor, peer)
	require.NoError(t, err)
	encrypted, err := svc.CreateOrOpenEncryptedDirectMessage(ctx, actor, regular.DM.ConversationID)
	require.NoError(t, err)

	t.Run("only eligible targets with viewer-relative avatars", func(t *testing.T) {
		rec := httptest.NewRecorder()
		h.listForwardTargets(rec, httptest.NewRequest(http.MethodGet, "/api/chat/forward-targets", nil), principal)
		require.Equal(t, http.StatusOK, rec.Code)
		assert.JSONEq(t, fmt.Sprintf(`{
			"conversations": [
				{"conversation_id":"%s","title":"General","kind":"channel","visibility":"public"},
				{"conversation_id":"%s","title":"Alice","kind":"dm","visibility":"dm","user_id":"%s","avatar_url":"/avatars/Alice.png"},
				{"conversation_id":"%s","title":"Bob","kind":"dm","visibility":"dm","user_id":"%s","avatar_url":"/avatars/Bob.png"}
			],
			"threads": []
		}`, channelID, self.DM.ConversationID, actor, regular.DM.ConversationID, peer), rec.Body.String())
	})

	msg, err := svc.SendMessage(ctx, SendMessageParams{
		ChannelID: channelID, SenderID: actor, ClientMsgID: uuid.NewString(), Body: "hello",
	})
	require.NoError(t, err)
	forward := func(id uuid.UUID) *httptest.ResponseRecorder {
		body := strings.NewReader(fmt.Sprintf(`{"destination_conversation_id":"%s"}`, id))
		req := httptest.NewRequest(http.MethodPost, "/api/messages/"+msg.MessageID.String()+"/forward", body)
		rec := httptest.NewRecorder()
		h.messageItem(rec, req, principal)
		return rec
	}

	t.Run("direct request to encrypted DM is rejected without writing", func(t *testing.T) {
		rec := forward(encrypted.DM.ConversationID)
		assert.Equal(t, http.StatusBadRequest, rec.Code)
		assert.JSONEq(t, `{"error":"cannot forward messages to encrypted conversations"}`, rec.Body.String())
		var count int
		require.NoError(t, pool.QueryRow(ctx, "SELECT COUNT(*) FROM messages WHERE channel_id = $1", encrypted.DM.ConversationID).Scan(&count))
		assert.Zero(t, count)
	})

	t.Run("regular DM for the same person accepts the forward", func(t *testing.T) {
		rec := forward(regular.DM.ConversationID)
		assert.Equal(t, http.StatusCreated, rec.Code, rec.Body.String())
	})

	t.Run("archiving only removes the target for the participant who archived it", func(t *testing.T) {
		_, err := svc.LeaveConversation(ctx, peer, regular.DM.ConversationID)
		require.NoError(t, err)
		forPeer, err := svc.ListForwardTargets(ctx, peer)
		require.NoError(t, err)
		assert.Empty(t, forPeer.Conversations)

		forActor, err := svc.ListForwardTargets(ctx, actor)
		require.NoError(t, err)
		assert.Contains(t, forActor.Conversations, ForwardTargetConversation{
			ConversationID: regular.DM.ConversationID,
			Kind:           "dm",
			Visibility:     "dm",
			Title:          "Bob",
			UserID:         &peer,
			AvatarURL:      "/avatars/Bob.png",
		})
	})
}
