# Admin API contract (agent-orchestrator-mcp)

Status: **Phase 1 IMPLEMENTED** (2026-12-04, backend repo, 64 Maven tests passing; smoke-tested by
frontend against the debug server). Phase 2 (DELETE) IMPLEMENTED (66 tests passing), smoke-tested.

## Run locally

```sh
# from the agent-orchestrator-mcp repo
SERVER_PORT=19999 MCP_ADMIN_TOKEN=<any secret> sh mvnw spring-boot:run
# Docker: HOST_PORT=19999 sh docker-debug.sh --mcp.admin.token=<secret>
# other origins: MCP_SECURITY_ALLOWED_ORIGIN_PATTERNS="https://dash.example.com,http://localhost:[*]"
# heartbeat interval: MCP_ADMIN_HEARTBEAT_INTERVAL (default 15s)
```

Port 9999 is the shared coordination server; use 19999 for dashboard development. Agents for test
data connect to `http://localhost:19999/mcp` (stateless HTTP).

## Auth and base

- Base path `/api/admin`. Every request, including SSE: `Authorization: Bearer <admin token>`.
  Token from `mcp.admin.token` / env `MCP_ADMIN_TOKEN`.
- No token configured → every `/api/admin/**` returns 404 (admin API off by default).
- Missing/wrong token → 401 with `WWW-Authenticate: Bearer`; 401 responses carry CORS headers.
- Disallowed `Origin` → 403 (McpOriginFilter). Unknown `/api/admin/*` path → 404.
- No `?access_token` query parameter; the UI streams SSE with `fetch()` + ReadableStream.
- CORS on `/api/admin/**` uses McpOriginFilter's origin list (default `http(s)://localhost:[*]`,
  `127.0.0.1`, `[::1]`); allows `Authorization`, GET/DELETE/OPTIONS; preflight skips auth.
  Other origins: `MCP_SECURITY_ALLOWED_ORIGIN_PATTERNS=https://dash.example.com,http://localhost:[*]`.
- Agent tokens and requestIds never appear in responses.

## Error shape (400/401/404)

```json
{"error": "not_found", "message": "Unknown question: 3f2c…"}
```

`error` ∈ `bad_request`, `unauthorized`, `not_found`.

## Conventions

- Instants: ISO-8601 UTC strings. Durations: integer seconds (`…Seconds` fields).
- List and stats responses include `serverTime` (for countdowns) and `seq` (see Consistency).
- Null fields are omitted from SSE payloads. `status` filter is case-insensitive.

## GET /api/admin/agents

Ordered by registration. `evictsAt` = lastActivity + agent idle timeout.

```json
{
  "serverTime": "2026-12-04T08:20:00Z",
  "seq": 42,
  "items": [
    {"id": "7030c763-…", "name": "frontend", "role": "frontend: …",
     "lastActivity": "2026-12-04T08:14:49Z", "evictsAt": "2026-12-04T08:24:49Z",
     "pendingIncoming": 1, "pendingOutgoing": 0}
  ]
}
```

## GET /api/admin/questions?from=&lt;agentId&gt;&to=&lt;agentId&gt;&status=pending|answered

All filters optional, combined with AND. Newest first. No pagination. Expired entries awaiting
cleanup are excluded. Bad UUID or status → 400.

```json
{
  "serverTime": "2026-12-04T08:20:00Z",
  "seq": 42,
  "items": [
    {"id": "q-uuid", "status": "answered",
     "from": {"id": "…", "name": "backend"}, "to": {"id": "…", "name": "frontend"},
     "createdAt": "…", "expiresAt": "…",
     "textLength": 1834, "excerpt": "first 512 chars…", "truncated": true,
     "answer": {"createdAt": "…", "retainedUntil": "…", "textLength": 40, "excerpt": "OK", "truncated": false}}
  ]
}
```

`answer` is `null` while pending. A question disappears at `answer.retainedUntil` (answered) or
`expiresAt` (pending).

## GET /api/admin/questions/{id}

Same fields as a list item, but `from`/`to` include `role`, and full texts replace excerpts.
Unknown or expired id → 404.

```json
{"id": "…", "status": "answered",
 "from": {"id": "…", "name": "…", "role": "…"}, "to": {"id": "…", "name": "…", "role": "…"},
 "createdAt": "…", "expiresAt": "…",
 "textLength": 1834, "text": "full question",
 "answer": {"createdAt": "…", "retainedUntil": "…", "textLength": 2, "text": "OK"}}
```

## GET /api/admin/stats

Counts include expired entries awaiting cleanup (that is what the capacity limits count).

```json
{
  "serverTime": "…",
  "seq": 42,
  "runId": "uuid, new on every start",
  "startedAt": "…",
  "agents": {"count": 4, "max": 256},
  "questions": {"count": 12, "pending": 3, "answered": 9, "max": 8912},
  "answers": {"count": 9, "max": 8912},
  "perSender": {"max": 1024, "highest": 7},
  "limits": {"maxTextLength": 32768, "excerptLength": 512, "maxNameLength": 64},
  "eviction": {"enabled": true, "intervalSeconds": 30, "questionTimeoutSeconds": 600,
               "answerRetentionSeconds": 600, "agentIdleTimeoutSeconds": 600},
  "mcp": {"protocol": "STATELESS", "endpoint": "/mcp", "toolResultFormat": "TOON"}
}
```

## GET /api/admin/events (text/event-stream)

```
id: 17
event: question-asked
data: {"type":"question-asked","seq":17,"timestamp":"2026-12-04T08:20:01Z", ...payload}
```

- First event on each connection: `event: hello` with `id:<current seq>`,
  `{"type":"hello","seq":<current>,"timestamp":"…","runId":"…"}`.
- `event: heartbeat`, `{"type":"heartbeat","timestamp":"…"}`, every 15 s, no `id` and no `seq`.
- Wire format has no space after the colon (`event:hello`, `id:0`); parse per the SSE spec.
- No replay; Last-Event-ID is ignored.

Payloads (all non-heartbeat events also carry `seq`):

```json
{"type":"agent-registered","timestamp":"…","agent":{"id":"…","name":"…","role":"…"}}
{"type":"agent-unregistered","timestamp":"…","agent":{"id":"…","name":"…","role":"…"},"removedQuestions":3}
{"type":"agent-evicted","timestamp":"…","agent":{"id":"…","name":"…","role":"…"},"removedQuestions":0}
{"type":"question-asked","timestamp":"…","questionId":"…","from":{"id":"…","name":"…"},"to":{"id":"…","name":"…"},"textLength":120,"excerpt":"…","truncated":false,"expiresAt":"…"}
{"type":"question-answered","timestamp":"…","questionId":"…","from":{…},"to":{…},"textLength":2,"excerpt":"OK","truncated":false,"retainedUntil":"…"}
{"type":"question-cancelled","timestamp":"…","questionId":"…","from":{…},"to":{…}}
{"type":"question-expired","timestamp":"…","questionId":"…","from":{…},"to":{…},"status":"pending|answered"}
```

- In question events `from` is always the sender and `to` the recipient (the answerer is `to`).
- `question-expired` fires when the cleanup job removes the entry (every 30 s by default), so it
  can lag `expiresAt`.
- Removing an agent drops its questions without per-question events; use `removedQuestions` and
  drop that agent's questions locally. Re-registration yields a new id.
- No agent-activity event: the UI refetches `/agents` every 30 s for countdowns.

## Consistency (client algorithm)

`seq` is global, monotonic, starts at 0 each run. Snapshots contain exactly the events `<= seq`.

1. Open the event stream; buffer events.
2. On `hello`: if `runId` differs from the known one, reset all state.
3. Fetch `/agents`, `/questions`, `/stats`.
4. Apply buffered and later events only where `event.seq > snapshot.seq`.
5. On reconnect, repeat from step 1.

## Phase 2 (IMPLEMENTED)

- `DELETE /api/admin/agents/{id}` → 204; emits `agent-unregistered` with `removedQuestions` and `"by":"admin"`.
- `DELETE /api/admin/questions/{id}` → 204; emits `question-cancelled` with `"by":"admin"`.
- Unknown or expired id → 404; malformed id → 400 (error shape).
- Deleting an agent removes all its conversations; the agent must register again.
- `by` is omitted when agents act themselves or when cleanup acts. No new event names.
