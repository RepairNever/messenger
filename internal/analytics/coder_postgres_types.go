package analytics

import "time"

// CoderPostgresStatus describes the last process and project checks for this run.
type CoderPostgresStatus struct {
	State      string                 `json:"state"`
	Slot       string                 `json:"slot"`
	Generation int64                  `json:"generation"`
	Host       string                 `json:"host,omitempty"`
	Port       int                    `json:"port,omitempty"`
	PID        int                    `json:"pid,omitempty"`
	ObservedAt time.Time              `json:"observed_at"`
	Projects   []CoderPostgresProject `json:"projects,omitempty"`
	Error      string                 `json:"error,omitempty"`
}

type CoderPostgresProject struct {
	Repository string   `json:"repository"`
	Database   string   `json:"database"`
	Role       string   `json:"role"`
	Schemas    []string `json:"schemas,omitempty"`
	Extensions []string `json:"extensions,omitempty"`
	Workdir    string   `json:"workdir"`
	State      string   `json:"state"`
	Error      string   `json:"error,omitempty"`
}

// CoderShellDatabase identifies the environment supplied when the native shell started.
type CoderShellDatabase struct {
	State      string `json:"state"`
	Workdir    string `json:"workdir"`
	Repository string `json:"repository,omitempty"`
	Database   string `json:"database,omitempty"`
}
