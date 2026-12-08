package tasks

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// TaskSearchDisplay describes the browser's numeric date/time formatting.
// API callers that omit it can search ISO dates and UTC times.
type TaskSearchDisplay struct {
	TimeZone        string   `json:"time_zone"`
	DateFormats     []string `json:"date_formats,omitempty"`
	DateTimeFormats []string `json:"datetime_formats,omitempty"`
	TemporalQuery   string   `json:"temporal_query,omitempty"`
	NumberQuery     string   `json:"number_query,omitempty"`
}

func parseTaskSearchDisplay(raw string) (TaskSearchDisplay, error) {
	var display TaskSearchDisplay
	if raw == "" {
		return display, nil
	}
	if err := json.Unmarshal([]byte(raw), &display); err != nil ||
		len(display.DateFormats) > 2 || len(display.DateTimeFormats) > 4 {
		return TaskSearchDisplay{}, errors.New("invalid search_display")
	}
	for _, format := range append(display.DateFormats, display.DateTimeFormats...) {
		if len(format) > 256 {
			return TaskSearchDisplay{}, errors.New("invalid search_display format")
		}
	}
	if display.TimeZone != "" {
		if _, err := time.LoadLocation(display.TimeZone); err != nil || display.TimeZone == "Local" {
			return TaskSearchDisplay{}, errors.New("invalid search_display time zone")
		}
	}
	return display, nil
}

func taskSearchPredicate(p ListTasksParams, args *argList) string {
	display := p.SearchDisplay
	pattern := args.add("%" + p.Search + "%")
	numberPattern, temporalPattern := pattern, pattern
	if display.NumberQuery != "" && display.NumberQuery != p.Search {
		numberPattern = args.add("%" + display.NumberQuery + "%")
	}
	if display.TemporalQuery != "" && display.TemporalQuery != p.Search {
		temporalPattern = args.add("%" + display.TemporalQuery + "%")
	}
	zone := args.add(cmp.Or(display.TimeZone, "UTC"))
	dateFormats := args.add(display.DateFormats)
	dateTimeFormats := args.add(display.DateTimeFormats)

	// A semi-join lets each source find matching IDs once, even when many
	// comments or selected field options match the same task.
	return fmt.Sprintf(`EXISTS (
		SELECT 1 FROM (
			SELECT id AS task_id FROM task
			WHERE public_id ILIKE %[1]s OR title ILIKE %[1]s OR description ILIKE %[1]s
			UNION ALL
			SELECT task_id FROM task_comment WHERE body ILIKE %[1]s
			UNION ALL
			SELECT v.task_id FROM task_field_value v
			JOIN task_field_definition f ON f.id = v.field_definition_id
			JOIN task owner ON owner.id = v.task_id AND owner.template_id = f.template_id
			LEFT JOIN LATERAL jsonb_array_elements_text(
				CASE WHEN f.type = 'enum' THEN jsonb_build_array(v.value_text)
					WHEN f.type = 'user' THEN jsonb_build_array(v.value_user_id)
					WHEN f.type IN ('users','multi_enum') AND jsonb_typeof(v.value_json) = 'array' THEN v.value_json
					ELSE '[]'::jsonb END
			) selected(value) ON true
			LEFT JOIN users u ON f.type IN ('user','users') AND u.status = 'active'
				AND u.role <> 'bot' AND u.id::text = selected.value
			LEFT JOIN enum_dictionary d ON d.id = f.enum_dictionary_id
			LEFT JOIN enum_dictionary_version ver ON ver.dictionary_id = d.id AND ver.version = d.current_version
			LEFT JOIN enum_dictionary_version_item item ON item.dictionary_version_id = ver.id
				AND item.value_code = selected.value AND item.is_active
			WHERE f.deleted_at IS NULL
			AND CASE
				WHEN f.type = 'text' THEN v.value_text ILIKE %[1]s
				WHEN f.type = 'number' THEN v.value_number::text ILIKE ANY (ARRAY[%[1]s, %[2]s])
				WHEN f.type = 'date' THEN v.value_date::text ILIKE %[3]s
					OR EXISTS (SELECT FROM unnest(%[5]s::text[]) fmt WHERE to_char(v.value_date::timestamp, fmt) ILIKE %[3]s)
				WHEN f.type = 'datetime' THEN
					to_char(v.value_datetime AT TIME ZONE %[4]s, 'YYYY-MM-DD"T"HH24:MI:SS') ILIKE %[3]s
					OR EXISTS (SELECT FROM unnest(%[6]s::text[]) fmt WHERE to_char(v.value_datetime AT TIME ZONE %[4]s, fmt) ILIKE %[3]s)
				ELSE coalesce(nullif(u.display_name, ''), u.email, item.value_name, selected.value) ILIKE %[1]s
			END
		) hits WHERE hits.task_id = t.id
	)`, pattern, numberPattern, temporalPattern, zone, dateFormats, dateTimeFormats)
}
