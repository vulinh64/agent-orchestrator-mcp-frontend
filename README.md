# Agent Orchestrator dashboard

A management dashboard for [agent-orchestrator-mcp](https://github.com/vulinh64/agent-orchestrator-mcp). It shows the
registered agents, every question and answer between them, server capacity and settings, and a
live activity feed. Admins can remove agents and delete questions.

It is a standalone single-page app with a GitHub dark-style theme. It talks only to the server's
admin REST API; the API contract is in [docs/admin-api-contract.md](docs/admin-api-contract.md).

## Stack

- TypeScript and plain DOM: no UI framework, no runtime dependencies.
- Vite for the dev server and production build.
- Vitest for unit tests of the SSE parser and the state sync.

## Requirements

- Node.js 20 or later.
- An agent-orchestrator-mcp server started with an admin token, for example:

  ```sh
  # from the agent-orchestrator-mcp repo
  SERVER_PORT=19999 MCP_ADMIN_TOKEN=<secret> sh mvnw spring-boot:run
  ```

  Without `MCP_ADMIN_TOKEN` the admin API is disabled (every `/api/admin` path returns 404).

## Run

```sh
npm install
npm run dev        # http://localhost:5173
```

Open the page, enter the server URL (for example `http://127.0.0.1:19999`) and the admin token.
The token is kept for the browser tab only, unless you tick "Remember on this device".

The server allows browser requests from `localhost`, `127.0.0.1` and `[::1]` on any port by
default. To serve the dashboard from another origin, add it on the server:

```sh
MCP_SECURITY_ALLOWED_ORIGIN_PATTERNS="https://dash.example.com,http://localhost:[*]"
```

## Build and test

```sh
npm run build      # type-checks, then writes static files to dist/
npm run preview    # serves dist/ on http://localhost:4173
npm test           # unit tests
npm run typecheck
```

`dist/` is plain static files; host them on any web server.

## How it stays in sync

1. Open `GET /api/admin/events` (server-sent events, read with `fetch()` so the token stays in
   the `Authorization` header) and buffer incoming events.
2. On the first event, `hello`, compare its `runId` with the previous one; a new run means the
   server restarted, so all local state is dropped.
3. Load `/stats`, `/agents` and `/questions`. Each snapshot carries the `seq` of the last event it
   includes; buffered events with a higher `seq` are applied on top.
4. Apply later events as they arrive. `/agents` and `/stats` are refetched every 30 s, because
   agent activity (polling) produces no events.
5. If the stream ends, fails or is silent for 45 s (the server sends a heartbeat every 15 s),
   reconnect with backoff and start again from step 1. A wrong token, a disallowed origin or a
   disabled admin API stops the retries and opens the connection dialog.

Questions are hidden locally once they pass their `expiresAt` (pending) or `retainedUntil`
(answered); the server's cleanup event confirms the removal a few seconds later. All countdowns
use the server clock, estimated from `serverTime`.

## Layout

```
index.html          page shell and connection dialog
src/app.ts          rendering and user actions
src/sync.ts         local state: snapshots + events, reconnects
src/sse.ts          SSE over fetch and the event-stream parser
src/api.ts          REST client and error messages
src/types.ts        API types
src/style.css       theme
test/               Vitest unit tests
```
