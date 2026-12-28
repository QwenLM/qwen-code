# Daemon access audit

[English](daemon-access-audit.md) | [简体中文](daemon-access-audit.zh-CN.md)

## Problem and scope

Diagnostic logs aggregate requests. In local Managed mode Java sees the Node proxy. S1 records direct peers at the Node front door of `qwen serve`, `qwen serve --managed`, and the pure `qwen serve --managed --managed-only` gateway. This is access history, not proof of employee identity or business actions. Shared tokens cannot distinguish people. Reverse proxies appear as peers; forwarded headers are ignored.

## Events

HTTP and SSE produce one terminal JSONL record on completion or disconnect, excluding successful GET `/health` probes; unauthenticated `/health` rejections are recorded without counting as authentication failures. Successful WebSocket upgrades produce `opened` and `closed` with the same UUID; failed handshakes produce a terminal decision, upstream 5xx responses are errors, and server-initiated closes and WebSocket close codes (`ws_<code>`) are retained as `closeReason`. Parked upgrades are not counted as accepted before replay.

Records include `timestamp`, server-generated `requestId`, `method`, `route`, `transport`, `auth`, `outcome`, `durationMs` and, when available, `sourceIp`, `status` and `traceId`. Route templates or fixed categories replace raw paths. No query strings, bearer values, cookies, payloads or client-supplied request IDs are stored. `none` means no observed authentication decision. Authentication and response outcome are distinct.

## Storage and query

Local discovery publishes `auditLogPath` alongside `logPath`. Disabling file logging disables audit storage. The asynchronous writer creates `audit.log` beside the active daemon log for stable runs, and under the sibling `audits/run-<runId>/audit.log` directory for fallback runs so retention cleanup never removes it, with mode `0600` on POSIX. At 10 MiB it rotates to one `audit.log.1`. A 4 MiB queue bounds pending data. Overflow and disk failures count dropped records and warn on stderr at most once per minute without failing requests. Local history is neither lossless nor tamper-proof.

`qwen daemon audit --port <port> --lines 50` reads the active file; add `--follow` to track rotation. S2/S3 add a process-global `GET /daemon/audit` snapshot and an on-demand Daemon Status panel for both front doors; in pure managed-only mode the same panel is mounted in the Local service status dialog, and that gateway's discovery record also publishes `auditLogPath`. The endpoint requires operator authority on the primary listener, a direct loopback peer and local Host (including `127/8` loopback aliases), and rejects forwarding and cross-site requests. Do not proxy this route: a local proxy that strips headers can look local. Never cache responses. Return only the latest 500 events of this run, newest first, plus the file drop count. Disabled file logging disables this view. No disk paths, correlation IDs or prior runs are exposed. The panel only mounts for same-origin loopback targets; its IP overview is labelled as covering all records in the window with a snapshot time, and refresh keeps previous rows visible until the new response arrives. Unavailable storage (404/503) has a distinct disabled message, and unavailable Inbox alert reads render a failure line without showing cached or rejected alert bodies. Filter by IP, remote peer or rejected authentication and paginate locally. Verify denial from other listeners and nonlocal peers, isolation across restarts, and UI refresh, empty and error states.

## Live access and local alerts

S4 counts open SSE and WebSocket transports independently of the 500-event history. IP summaries describe the visible window, not people. S5 retains the last 20 alerts in process memory. A remote address first succeeding with authentication or failing authentication five times within 60 seconds triggers an alert. Success resets failures. Suppress repeated failure alerts for ten minutes. Retain at most 1024 recently observed remote peers; eviction or restart resets recognition. Event Inbox uses the same operator checks with `?alerts=1` and never publishes these alerts to a workspace. Verify stream cleanup, deduplication and local-only visibility.

## Validation and acceptance

Use isolated listeners to compare authenticated and rejected requests, spoofed forwarding headers, SSE disconnects and ordinary and Managed WebSocket handshakes. Verify one terminal event per request, correct peer and authentication, no secret values, bounded rotation, refusal of unsafe files and correct CLI instance selection.
