package analytics

import (
	"context"
	"errors"
	"fmt"
	"sync"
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

// RunDirectMessages drains both task stages independently of the Kilo worker.
func (s *Service) RunDirectMessages(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier) {
	bot, err := uuid.Parse(s.cfg.OpenSpecAnalyticsBotUserID)
	if !s.cfg.OpenSpecAnalyticsEnabled || !s.cfg.BotAPIEnabled || err != nil || bot == uuid.Nil {
		return
	}
	analyticsLog := s.log.With(zap.String("stage", "analytics"))
	coderLog := s.log.With(zap.String("stage", "coder"))
	sendAnalytics := func(ctx context.Context, job q.AnalyticsClaimDMRow) error {
		err := deliverDirectMessage(ctx, messages, notifier, job)
		if err == nil {
			err = s.q.AnalyticsCompleteDM(ctx, job.EntryID)
		}
		if err != nil {
			return fmt.Errorf("task %s entry %s: %w", job.PublicID, job.EntryID, err)
		}
		return nil
	}
	sendCoder := func(ctx context.Context, job q.CoderClaimDMRow) error {
		err := deliverCoderDirectMessage(ctx, messages, notifier, job)
		if err == nil {
			err = s.q.CoderCompleteDM(ctx, job.ID)
		}
		if err != nil {
			return fmt.Errorf("task %s run %s notification %d: %w", job.PublicID, job.RunID, job.ID, err)
		}
		return nil
	}
	poll := time.NewTicker(2 * time.Second)
	defer poll.Stop()
	for ctx.Err() == nil {
		// Give each queue a turn even when the other has a backlog.
		analytic := tryDirectMessage(ctx, bot, analyticsLog, s.q.AnalyticsClaimDM, sendAnalytics)
		coder := tryDirectMessage(ctx, bot, coderLog, s.q.CoderClaimDM, sendCoder)
		if analytic || coder {
			continue
		}
		select {
		case <-ctx.Done():
			return
		case <-poll.C:
		}
	}
}

func tryDirectMessage[T any](ctx context.Context, bot uuid.UUID, log *zap.Logger, claim func(context.Context, uuid.UUID) (T, error), send func(context.Context, T) error) bool {
	job, err := claim(ctx, bot)
	if err != nil {
		if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
			log.Warn("Task DM lookup failed", zap.Error(err))
		}
		return false
	}
	attempt, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	if err := send(attempt, job); err != nil && ctx.Err() == nil {
		log.Warn("Task DM delivery will retry", zap.Error(err))
	}
	return true
}

type taskDirectMessage struct {
	bot, task                      uuid.UUID
	publicID, clientID, href, text string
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
	return sendTaskDirectMessages(ctx, messages, notifier, job.RecipientIds, taskDirectMessage{
		bot: job.BotID, task: job.TaskID, publicID: job.PublicID,
		clientID: "analytics:" + job.EntryID.String(), href: chat.TaskHref(job.PublicID), text: text,
	})
}

func deliverCoderDirectMessage(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier, job q.CoderClaimDMRow) error {
	return sendTaskDirectMessages(ctx, messages, notifier, job.RecipientIds, taskDirectMessage{
		bot: job.BotID, task: job.TaskID, publicID: job.PublicID,
		clientID: fmt.Sprintf("coder:%s:%d", job.RunID, job.ID), href: chat.TaskHref(job.PublicID) + "#coder", text: job.Body,
	})
}

func sendTaskDirectMessages(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier, recipients []uuid.UUID, job taskDirectMessage) error {
	// Give both chats the full claim deadline. Retrying the same client ID is safe in each chat.
	var sends sync.WaitGroup
	errs := make([]error, len(recipients))
	for i, recipient := range recipients {
		sends.Go(func() {
			if err := job.sendTo(ctx, messages, notifier, recipient); err != nil {
				errs[i] = fmt.Errorf("recipient %s: %w", recipient, err)
			}
		})
	}
	sends.Wait()
	return errors.Join(errs...)
}

func (job taskDirectMessage) sendTo(ctx context.Context, messages *chat.Service, notifier chat.DMNotifier, recipient uuid.UUID) error {
	conversation, err := messages.CreateOrOpenDirectMessage(ctx, job.bot, recipient)
	if err != nil {
		return err
	}
	if len(conversation.DirectDeliveries) > 0 {
		notifier.SendChatDirectServerEvents(conversation.DirectDeliveries)
	}
	result, err := messages.SendMessage(ctx, chat.SendMessageParams{
		ChannelID:   conversation.DM.ConversationID,
		SenderID:    job.bot,
		ClientMsgID: job.clientID,
		Body:        job.publicID + " — " + job.text,
		Entities: []chat.MessageEntity{{
			Kind:     chat.MessageEntityKindTask,
			TargetID: job.task,
			Label:    job.publicID,
			Href:     job.href,
			End:      int32(utf8.RuneCountInString(job.publicID)),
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
