package analytics

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/google/uuid"
	"github.com/yuin/goldmark"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
	"msgnr/internal/features"
)

// Only rendered Markdown images count. In particular, a pasted example inside
// a code block must not grant a worker access to an attachment.
func taskImages(taskID uuid.UUID, description string) []TaskImage {
	const prefix = "msgnr-attachment://task/"
	if !strings.Contains(description, prefix) {
		return nil
	}
	raw := []byte(description)
	doc := goldmark.DefaultParser().Parse(text.NewReader(raw))
	seen := make(map[uuid.UUID]bool)
	var images []TaskImage
	_ = ast.Walk(doc, func(node ast.Node, entering bool) (ast.WalkStatus, error) {
		image, ok := node.(*ast.Image)
		if !ok || !entering {
			return ast.WalkContinue, nil
		}
		path, ok := strings.CutPrefix(string(image.Destination), prefix)
		owner, attachment, slash := strings.Cut(path, "/")
		if !ok || !slash || !strings.EqualFold(owner, taskID.String()) || len(attachment) != 36 {
			return ast.WalkSkipChildren, nil
		}
		id, err := uuid.Parse(attachment)
		if err != nil || id == uuid.Nil || seen[id] {
			return ast.WalkSkipChildren, nil
		}
		seen[id] = true
		name := strings.TrimSpace(string(util.UnescapePunctuations(image.Text(raw))))
		if name == "" {
			name = id.String()
		}
		images = append(images, TaskImage{ID: id.String(), Name: name})
		return ast.WalkSkipChildren, nil
	})
	return images
}

// TaskImageOwner authorizes the immutable Start reference. The task service
// independently checks that the attachment still belongs to the returned task.
func (s *Service) TaskImageOwner(ctx context.Context, session, bot uuid.UUID, token string, attachment uuid.UUID) (uuid.UUID, error) {
	row, err := s.assignedSession(ctx, session, bot)
	if err != nil {
		return uuid.Nil, err
	}
	if row.ResetRequestedAt != nil {
		return uuid.Nil, ErrResetPending
	}
	if err = requireLease(ctx, s.q, row, token); err != nil {
		return uuid.Nil, err
	}
	flags, err := features.ResolveAnalytics(ctx, s.cfg, s.q)
	if err != nil {
		return uuid.Nil, err
	}
	if !flags.OpenSpecAnalytics {
		return uuid.Nil, ErrFeatureDisabled
	}
	var source Source
	if err := json.Unmarshal(row.Source, &source); err != nil {
		return uuid.Nil, err
	}
	for _, ref := range source.Images {
		if ref.ID == attachment.String() {
			return row.TaskID, nil
		}
	}
	return uuid.Nil, ErrNotFound
}
