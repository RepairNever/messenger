package chat

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestMentionedUserIDsFromEntities_DeduplicatesUsers(t *testing.T) {
	userID := uuid.New()
	otherUserID := uuid.New()

	got := mentionedUserIDsFromEntities([]MessageEntity{
		{Kind: MessageEntityKindUser, TargetID: userID},
		{Kind: MessageEntityKindTask, TargetID: uuid.New()},
		{Kind: MessageEntityKindUser, TargetID: userID},
		{Kind: MessageEntityKindUser, TargetID: otherUserID},
	})

	require.Equal(t, []uuid.UUID{userID, otherUserID}, got)
}

func TestValidateEntityHref(t *testing.T) {
	require.NoError(t, validateEntityHref("/tasks/dev-1", "/tasks/dev-1"))
	require.Error(t, validateEntityHref("/tasks/dev-2", "/tasks/dev-1"))
	require.Error(t, validateEntityHref("", "/tasks/dev-1"))
}

func TestNormalizeTaskEntityHref(t *testing.T) {
	for _, href := range []string{"/tasks/dev-1", "/tasks/dev-1#coder"} {
		got, err := normalizeTaskEntityHref(href, "DEV-1")
		require.NoError(t, err)
		require.Equal(t, href, got)
	}
	for _, href := range []string{"/tasks/dev-2#coder", "/tasks/dev-1#other", "/tasks/dev-1?tab=1#coder", "https://other.invalid/tasks/dev-1#coder"} {
		_, err := normalizeTaskEntityHref(href, "DEV-1")
		require.Error(t, err, href)
	}
}
