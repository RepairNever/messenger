# Msgnr — Corporate Messenger

A production-grade Slack-like team messenger built with Go and Vue 3. Installable as a Progressive Web App with offline-resilient app shell, Web Push notifications, and a Tauri-ready desktop abstraction layer.

## Architecture

- **Backend**: Go modular monolith (auth, chat, sequencing, bootstrap, sync, notifications, calls, tasks)
- **Frontend**: Vue 3 + TypeScript + Tailwind CSS, installable PWA
- **Media Plane**: LiveKit SFU for audio/video/screen sharing
- **Protocol**: Binary protobuf over WebSocket, event-sourced via append-only log

## Technology Stack

### Backend (Go)

- **Web Framework**: Custom HTTP server with `github.com/gobwas/ws` for WebSocket
- **Database**: PostgreSQL with `github.com/jackc/pgx/v5` driver, `sqlc` for type-safe queries
- **Configuration**: `github.com/spf13/viper` for environment-based config
- **Logging**: `go.uber.org/zap` for structured logging
- **Metrics**: `github.com/prometheus/client_golang` for Prometheus monitoring
- **Testing**: `github.com/stretchr/testify`, Testcontainers for integration tests
- **Cryptography**: `golang.org/x/crypto` for JWT and password hashing
- **Protobuf**: `google.golang.org/protobuf` for message serialization (buf-managed)

### Frontend (Vue 3)

- **Framework**: Vue 3.5, Vue Router 5, Pinia 3
- **Build**: Vite 6 with code-splitting (vendor-core, vendor-livekit, vendor-emoji, vendor-proto)
- **PWA**: `vite-plugin-pwa` (Workbox-based), service worker with precache, prompt-to-reload updates
- **Push Delivery**: Web Push (VAPID) via `github.com/SherClockHolmes/webpush-go`
- **Styling**: Tailwind CSS 3 with Slack-inspired dark theme
- **Components**: Ant Design Vue 4 (auto-imported)
- **Real-time**: LiveKit client SDK for voice/video calls
- **Proto**: `@bufbuild/protobuf` for typed WS protocol

## Quick Start

1. Copy environment configuration:
   ```bash
   cp .env.example .env
   ```

2. Install dependencies:
   ```bash
   make deps
   cd web && npm install
   ```

3. Run the backend:
   ```bash
   make run
   ```

4. Run the frontend (dev):
   ```bash
   cd web && npm run dev
   ```

## Development

### Build
```bash
make build                    # Go backend
cd web && npm run build       # Frontend (generates SW and web/web_client.tar.gz from dist)
cd web && npm run tauri:build # macOS desktop bundle (Tauri v2 shell)
```

On macOS, the desktop build checks that the selected SDK can link with the installed
Command Line Tools and falls back to a compatible installed SDK when needed. Set
`SDKROOT` explicitly to use a particular SDK.

macOS builds also enable `CI=true` by default to skip Finder automation when
packaging the DMG, and show verbose packaging diagnostics. The installer still
includes the app and Applications shortcut. Set `CI=false` explicitly to retain
Finder's icon layout customization.

### Client and server versions

Hover over the info button next to **Msgnr** to see both versions, or click it
to open **About Msgnr**. Each successful release build increments its own
version in the current checkout.

| Command | Version change | Source |
| --- | --- | --- |
| `make build`, `make build-linux` | Server patch, e.g. `0.1.9` → `0.1.10` | `internal/version/VERSION` |
| `npm run build`, `npm run tauri:build` in `web/` | Client patch, e.g. `0.40.9` → `0.40.10` | `web/package.json` |
| `npm run tauri:build:minor` in `web/` | Client minor, e.g. `0.40.9` → `0.41.0` | `web/package.json` |

Tauri and the web client share one version. The build updates the npm, Tauri
and Cargo manifests and lockfiles together. The internal `build:assets` step
compiles the frontend using that version. Include the updated files and
`web/web_client.tar.gz` in the release commit to carry the numbers across
checkouts. Development runs, tests and direct `go build` use the saved version.
Docker builds read the saved server version and the prebuilt web archive.

The WebSocket handshake exchanges these versions independently of
`protocol_version`. An older server can omit its version, in which case the
client displays **Unavailable**.

### Run Tests
```bash
make test                     # Go tests (unit + integration via Testcontainers)
cd web && npm test            # Frontend tests (Vitest + jsdom)
```

### Desktop Dev (macOS)
```bash
cd web && npm run tauri:dev
```

### Generate Protocol Buffers
```bash
make proto                    # Regenerates Go + TypeScript from api/proto/packets.proto
```

### Generate SQL
```bash
make sqlc                     # Regenerates Go from internal/repo/queries/*.sql
```

## Production deployment

For the complete messenger behind an existing host Nginx, use
[`compose-prod.yml`](compose-prod.yml) and the
[Ubuntu deployment guide](docs/compose-production.md).

The frontend Docker image uses the committed `web/web_client.tar.gz`. Regenerate
and commit that archive from your development machine or CI after frontend changes;
production deployment packages it directly without compiling the web client.

For the backend image by itself, see [the backend deployment guide](docs/production.md)
and `.env.production.example`. `.env.example` and the bundled `compose.yml` are
development configurations.

## Configuration

The application uses Viper for configuration management. Configuration can be set via:

- `.env` file (see `.env.example`)
- Environment variables

Key configuration options:

| Variable | Description | Default |
|---|---|---|
| `PORT` | Server port | `8080` |
| `DATABASE_URL` | PostgreSQL connection string | — |
| `JWT_SECRET` | JWT signing secret | — |
| `LIVEKIT_URL` | LiveKit server URL | — |
| `LIVEKIT_API_KEY` | LiveKit API key | — |
| `LIVEKIT_API_SECRET` | LiveKit API secret | — |
| `VAPID_PUBLIC_KEY` | Web Push VAPID public key | — |
| `VAPID_PRIVATE_KEY` | Web Push VAPID private key | — |
| `VAPID_SUBJECT` | Web Push subject (`mailto:` or `https:`) | — |
| `PUSH_RATE_LIMIT_WINDOW` | In-memory per-user push rate limit window | `1s` |
| `PUSH_TTL_SECONDS` | Web Push TTL (seconds) | `60` |
| `USER_CALENDARS_ENABLED` | Enables named calendars and participant access. Personal calendars are always available. Restart the backend to apply. Disabling hides existing named calendars and preserves their events and memberships. | `false` |
| `DAYOFFS_ENABLED` | Set to `true` to show the Dayoffs calendar in web and desktop clients. The Dayoffs API is available in either setting. | `false` |
| `BOT_API_ENABLED` | Feature flag for the `/api/bot/v1` HTTP API (see [BOT_API.md](BOT_API.md)) | `true` |
| `BOT_API_MAX_WAIT_SECONDS` | Server-side cap on `/api/bot/v1/events` `wait_seconds` | `30` |
| `BOT_API_EVENTS_MAX_LIMIT` | Cap on `/api/bot/v1/events` `limit` | `500` |
| `BOT_API_RATE_LIMIT_RPS` | Per-bot token bucket rate | `10` |
| `BOT_API_RATE_LIMIT_BURST` | Per-bot token bucket burst | `20` |
| `BOT_API_MAX_CONCURRENT_POLLS` | Concurrent `wait_seconds>0` event polls per bot | `2` |

## Project Structure

```
cmd/server/              # Application entry point (single binary)
internal/
  auth/                  # Authentication, JWT, user CRUD, avatar upload
  botapi/                # Bot-facing HTTP API (/api/bot/v1: events long-poll, messaging, tasks)
  bootstrap/             # Paginated WS bootstrap (initial data load)
  calls/                 # LiveKit voice/video call management
  chat/                  # Messaging, reactions, threads, history
  config/                # Viper-based config from .env
  database/              # PostgreSQL connection pool (pgx)
  events/                # Append-only event log, LISTEN/NOTIFY, event bus
  admin/                 # Admin operations (user management)
  tasks/                 # Task tracker CRUD
  sync/                  # SyncSince recovery, ack cursor, retention
  storage/               # Minio object storage client
  ws/                    # WebSocket server, protobuf envelope dispatch
  logger/                # Zap structured logging
  metrics/               # Prometheus metrics
  push/                  # Web Push service + HTTP handlers
  repo/queries/          # SQL queries for sqlc generation
  gen/                   # Generated code (proto, sqlc)
api/proto/               # Protocol buffer definitions (buf-managed)
migrations/              # Database schema

web/                     # Vue 3 frontend
  public/                # Static assets, PWA icons, favicons
  src/
    components/          # Vue components (chat, sidebar, calls, tasks, admin)
    composables/         # Composables (session orchestrator, offline queue, PWA)
    services/            # HTTP clients, storage adapters, sound engine, ID generation
    stores/              # Pinia stores (auth, ws, chat, call, tasks)
    views/               # Route views (Login, Main, Admin)
    router/              # Vue Router config
    shared/proto/        # Generated TypeScript protobuf
```

## Features

- **Channels & DMs**: Public/private channels, direct messages, threaded replies
- **Real-time**: Binary protobuf over WebSocket, event-sourced consistency
- **Voice/Video Calls**: LiveKit-powered with noise suppression (RNNoise), echo cancellation, gain control
- **Task Tracker**: Built-in task management with custom fields, statuses, attachments
- **File Attachments**: Minio-backed object storage for images, documents, media
- **Unread Tracking**: Per-conversation unread counts with server-authoritative read cursors
- **Presence & Typing**: Online/away status, typing indicators
- **Admin Panel**: User management, force password change, workspace settings
- **PWA**: Installable from browser, service worker with precache, prompt-to-reload updates, offline-resilient app shell
- **Push Notifications**: VAPID-backed Web Push with service worker delivery and click-to-focus/open behavior
- **Notification Sounds**: Custom call ring (looping while invite is active) and message ping on inactive tabs (cooldown + notification-level aware)
- **Audio Settings**: Slack-style device selection, mic test with level meter, noise suppression / echo cancellation / AGC toggles, microphone gain slider

## Monitoring

Prometheus metrics on `/metrics` endpoint (when configured):

- `websocket_connections_total` / `websocket_connections_active`
- `messages_received_total` / `messages_sent_total`
- `database_connections_active`
- `http_requests_total` / `http_request_duration_seconds`
