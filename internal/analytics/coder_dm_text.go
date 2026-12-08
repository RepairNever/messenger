package analytics

import "strings"

func coderQuestionDM(entry CoderEntry) string {
	const notice = "Coder needs your answer."
	for _, item := range entry.Questions {
		if detail := strings.TrimSpace(item.Question); detail != "" {
			return coderNoticeDetail(notice, detail)
		}
	}
	return notice
}

func coderPhaseDM(phase string, entries []CoderEntry) string {
	var notice string
	switch phase {
	case "paused":
		notice = "Coder paused."
	case "failed":
		notice = "Coder failed."
	case "blocked":
		notice = "Coder is blocked."
	case "completed":
		return "Coder completed the change. The published branches are ready for review."
	default:
		return ""
	}
	// The worker includes the reason in the activity or error for this transition.
	for _, entry := range entries {
		if entry.Status == phase && oneOf(entry.Kind, "activity", "error") {
			detail := strings.TrimSpace(entry.Title)
			if phase == "paused" {
				detail = strings.TrimPrefix(detail, "Paused. ")
			}
			return coderNoticeDetail(notice, detail)
		}
	}
	return notice
}

func coderNoticeDetail(notice, detail string) string {
	if detail == "" {
		return notice
	}
	// Keep the DM short even when a Git error includes the entire command output.
	const previewRunes = 400
	count := 0
	for offset := range detail {
		if count == previewRunes {
			return notice + " " + detail[:offset] + "…"
		}
		count++
	}
	return notice + " " + detail
}
