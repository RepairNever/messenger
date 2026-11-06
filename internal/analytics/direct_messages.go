package analytics

import (
	"context"
	"errors"
	"fmt"

	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"go.uber.org/zap"

	"msgnr/internal/chat"
	q "msgnr/internal/gen/analyticsqueries"
)

func directMessageKind(projection any, inputKind string, session q.AnalyticsSession) string {
	switch event := projection.(type) {
	case Question:
		if event.Status == "pending" && event.Revision == 1 {
			return "question"
		}
	case Error:
		if event.Code == WorkspaceResetRequiredCode {
			// This is a finished-work notification. Its error entry supplies the reason at delivery.
			return "finished"
		}
	case Result:
		return "published"
	case Outcome:
		// A publication has its own result. An unchanged update finishes in validation.
		if event.Outcome != "completed" || (inputKind != "start" && inputKind != "message") {
			return ""
		}
		phase := session.Phase
		if phase == "awaiting_input" && session.ResumePhase != nil {
			phase = *session.ResumePhase
		}
		if phase == "exploring" || phase == "validating" {
			return "finished"
		}
	}
	return ""
}

// RunDirectMessages drains accepted analytics events independently of the Kilo worker.
func (s *Service) RunDirectMessages(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier) {
	bot, err := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
	if !s.cfg.OpenSpecAnalyticsEnabled || !s.cfg.BotAPIEnabled || err != nil || bot == uuid.Nil {
		return
	}
	poll := time.NewTicker(2 * time.Second)
	defer poll.Stop()
	for ctx.Err() == nil {
		job, err := s.q.AnalyticsClaimDM(ctx, bot)
		if err == nil {
			attempt, cancel := context.WithTimeout(ctx, 15*time.Second)
			err := deliverDirectMessage(attempt, messages, notifier, job)
			if err == nil {
				err = s.q.AnalyticsCompleteDM(attempt, job.EntryID)
			}
			cancel()
			if err != nil && ctx.Err() == nil {
				s.log.Warn("Analytics DM delivery will retry", zap.Stringer("entry", job.EntryID), zap.String("task", job.PublicID), zap.Error(err))
			}
			continue
		}
		if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
			s.log.Warn("Analytics DM lookup failed", zap.Error(err))
		}
		select {
		case <-ctx.Done():
			return
		case <-poll.C:
		}
	}
}

func deliverDirectMessage(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier, job q.AnalyticsClaimDMRow) error {
	var text string
	switch job.Kind {
	case "question":
		text = "The analytics agent needs your answer."
	case WorkspaceResetRequiredCode:
		text = "Analytics stopped because its workspace projects changed or a checkout is missing. Open the Analytic tab and choose Reset analytics to start again."
	case "finished":
		text = "The analytics agent finished the prompt."
	case "published":
		text = "The analytics agent published the OpenSpec change."
	default:
		return fmt.Errorf("unknown analytics notification kind %q", job.Kind)
	}
	conversation, err := messages.CreateOrOpenDirectMessage(ctx, job.BotID, job.RecipientID)
	if err != nil {
		return err
	}
	if len(conversation.DirectDeliveries) > 0 {
		notifier.SendChatDirectServerEvents(conversation.DirectDeliveries)
	}
	result, err := messages.SendMessage(ctx, chat.SendMessageParams{
		ChannelID:   conversation.DM.ConversationID,
		SenderID:    job.BotID,
		ClientMsgID: "analytics:" + job.EntryID.String(),
		Body:        job.PublicID + " — " + text,
		Entities: []chat.MessageEntity{{
			Kind:     chat.MessageEntityKindTask,
			TargetID: job.TaskID,
			Label:    job.PublicID,
			Href:     chat.TaskHref(job.PublicID),
			End:      int32(utf8.RuneCountInString(job.PublicID)),
		}},
	})
	if err != nil {
		return err
	}
	if len(result.DirectDeliveries) > 0 {
		notifier.SendChatDirectServerEvents(result.DirectDeliveries)
	}
	return nil
}
