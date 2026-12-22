# Daemon Status Online Log Viewer (`GET /daemon/logs`)

[English](daemon-status-logs-viewer.md) | [简体中文](daemon-status-logs-viewer.zh-CN.md)

Status: Implemented (local branch `feat/web-shell-daemon-logs-viewer`)  
Date: 2026-12-18

## Problem Statement

When the daemon reports `daemon_log_degraded` or an operator is triaging runtime issues inside Web Shell's **Daemon Status → Diagnostics** tab, `LogsAndStartupCard` only surfaces metadata (`logHealth`, `logMode`, `logPath`, drop counters). Operators had to leave the browser, SSH or open a terminal, and manually tail the log file on disk. At the same time, exposing raw log files over HTTP carries three clear hazards: unauthorized remote/non-primary reads, unbounded memory spikes on multi-megabyte log files, and plaintext credential leakage.

## Goals

1. Expose a controlled, read-only `GET /daemon/logs` endpoint restricted to the primary daemon connection and its runtime credential.
2. Bound disk and memory usage with a fixed trailing byte window and line cap while refusing symlinks and non-regular files.
3. Redact sensitive credentials on the server before filtering or returning log text.
4. Provide a collapsed-by-default, zero-polling online log viewer card inside **Daemon Status → Diagnostics** that works even when `detail=full` fails and degrades gracefully against older daemons.

## Scope Boundaries

- In scope: `GET /daemon/logs` backend route, telemetry route normalization, Vite dev proxy entry, `@qwen-code/sdk` / `@qwen-code/web-shell/daemon-react-sdk` types & `DaemonClient.getDaemonLogs`, and `DaemonLogsViewerCard` in Diagnostics.
- Out of scope: live SSE log streaming, archive/rotated log browsing, memory pressure / perf / workspaces cards, and diagnostic export changes (owned by W3-S2).

## Design

### 1. Route Ownership and Security Gate

- **Route**: `GET /daemon/logs`
- **Ownership**: `process-global` (serves the shared daemon process log).
- **Access control**: Uses `createPrimaryRuntimeCredentialGate(deps.runtimeToken)`, matching `/daemon/cleanup` and `/daemon/update`. Non-primary listeners (`remote-access`, `local-control`) and missing or invalid runtime bearer tokens are rejected with `403` and `code: "logs_connection_unsupported"`. When a runtime token is configured, a missing or wrong bearer token is rejected earlier by the global auth middleware with `401`; the Web Shell shows the same primary-connection/credential notice for both statuses.
- **Caching**: Every response sets `Cache-Control: no-store`.

### 2. Query Parameters and Strict Validation

Invalid parameters always return `400` with an explicit error code (never silently coerced):

| Parameter   | Type / Constraint                                                     | Default | Error Code           |
| ----------- | --------------------------------------------------------------------- | ------- | -------------------- |
| `tailLines` | Positive decimal integer, `1 <= tailLines <= 500`                     | `200`   | `invalid_tail_lines` |
| `level`     | Enum `INFO` \| `WARN` \| `ERROR` (case-insensitive)                   | unset   | `invalid_log_level`  |
| `search`    | String, length `<= 200`, no ASCII control chars (`0x00–0x1F`, `0x7F`) | unset   | `invalid_log_search` |

Repeated query keys (parsed by Express as arrays) are rejected with the corresponding `400` code. `search` uses literal, case-insensitive substring matching (`String.prototype.includes`) — user input is never compiled into a `RegExp`.

### 3. Bounded Tail Read and Symlink Defense

- Reads only the active path reported by `daemonLog.getLogPath()`.
- When `daemonLog` is absent, `mode === 'stderr-only'`, `logPath` is empty, or the file returns `ENOENT`, the endpoint returns `200` with `available: false` and `reason: 'stderr_only' | 'log_unavailable'` instead of `500`.
- Before opening, `lstat` verifies the target is a regular file and not a symlink. Opening uses `O_RDONLY | O_NOFOLLOW` (atomic symlink defense returning `ELOOP`), followed by `handle.stat()` to confirm the open descriptor is still a regular file. Violations return `403` with `code: "log_path_rejected"` without reading target bytes.
- Reads at most the trailing `512 KiB` (`MAX_DAEMON_LOG_READ_BYTES = 524288`). When `fileSizeBytes > 512 KiB`, bytes up to and including the first `\n` are discarded so partial lines and split UTF-8 code points at the window edge are never emitted.
- Standard `daemon-logger.ts` lines (`ISO-8601 [LEVEL] [DAEMON] ...`) start a structured entry; subsequent indented stack-trace or continuation lines attach to the preceding entry so filtering by `ERROR` or searching a stack frame preserves full context.

### 4. Server-Side Credential Redaction

`redactDaemonLogText` runs **before** `?search=` filtering so callers cannot probe secret values via search side channels. All rules use linear-time patterns without nested quantifiers (ReDoS-free):

- `Bearer` / `Basic` tokens and `Authorization` / `Proxy-Authorization` headers (including multi-parameter `Digest` headers and backslash-escaped quoted header values, immediately after `:`/`=` or after a `Bearer`/`Basic`/`Token`/`Digest` scheme word; quoted values stay redacted through end-of-line when the quote is unclosed, including a trailing unpaired backslash). Unquoted `Authorization` / `Proxy-Authorization` values using any other RFC 7235 scheme (`Negotiate`, `AWS4-HMAC-SHA256`, `OAuth`, `SCRAM-SHA-256`, …) redact through end of line so scheme parameters cannot leak. Scheme tokens accept the full RFC 7235 `tchar` set (digits and `_ - . ~` etc. may start a scheme), and quoted credentials after a known `Bearer`/`Basic`/`Token`/`Digest` scheme redact while keeping the scheme word (`Bearer "[REDACTED]"`), including when extra unquoted tokens sit between the scheme and the quoted credential, and every quoted value on the same line after an `Authorization`/`Proxy-Authorization` prefix redacts (plain or escaped quoting, keeping trailing unquoted non-sensitive `key=value` fields).
- Quoted (backslash-escape aware) and unquoted key/value pairs for `secret_key` with its camelCase, `aws`-prefixed and `*_base` spellings (`secretKey`, `awsSecretKey`, `secret_key_base`, `secretKeyBase`, `awsSecretKeyBase`), `aws_secret_access_key`, `secret_access_key`, `access_key`, `api_key`, `access_token`, `refresh_token`, `id_token`, `auth_token`, `runtime_token`, `session_token`, `bearer_token`, `csrf_token`, `token`, `password`, `passphrase`, `passwd`, `pwd`, `secret`, `client_secret`, `private_key`, `cookie`, `set-cookie`, `x-api-key`, `x-auth-token`, plus quoted HTTP `Cookie` / `Set-Cookie` pairs. A `Cookie`/`Set-Cookie` header value containing an escaped-quote token (the form the daemon writer produces) redacts from the header name through that header: inside a quoted writer field (`headers="..."`) only that field is redacted, a direct header is bounded to its `;`-separated pairs before a following `key=` log field (boundary candidates inside escaped-quote token spans do not count), and an unknown boundary conservatively redacts through end of line, so later `note`/`status` fields and the message survive; the escaped-quote presence check is non-backtracking, and unescaped quote positions / escaped quote tokens are collected once per line with binary search, so long backslash runs and lines with many Cookie headers stay linear. Cookie pair names inside a header may contain any number of space-separated words (`api key`, `x api key`, longer); a header containing such a pair is redacted whole fail-closed instead of leaving later pairs, a pair name with whitespace before `=` (`sid =abc`) also counts as spaced and redacts the whole header, and a space+`key=` boundary before a later `;` that lies outside quotes and is followed by another `name=` pair is treated as part of an unquoted Cookie value and fails closed through the header (semicolons inside quoted message fields or plain trailing text do not swallow later log fields). Key words may be separated by spaces as well as `_`/`-` (`api key`, `x api key`, `client secret`), in both the plain and the escaped pass. A `Cookie:` header keeps such keys intact too: the sensitive key/value pass no longer treats the header name as its own key, so `Cookie: api key=…` redacts the value instead of eating the first key word. Key matching has no left word boundary, so composite keys redact from their sensitive suffix while the prefix stays visible in the key name (`dbPassword`, `userPassword`, `dbPwd`, `apiToken`, `xAuthToken`, `webhookSecret`, `signingSecret`, `jwtSecretKey`, `appSecretKey`, `accessKeySecret`, `privateKeyPassphrase`, and arbitrarily long prefixes). JSON-escaped pairs are redacted by a dedicated escape-depth-aware scan: it collects escaped quote tokens (`\"`, deeper `\\\"`, `\u0022`/`\u0027`), matches keys by sensitive suffix with any prefix (`auth/api_key`, `api key`, `user@password`, `用户password`, `$password`, `\"authorization\"`), accepts `:`/`=`/`\u003a` as the separator (the escaped colon at any backslash-run depth), and closes a value at the next token whose backslash run matches the opener's escape depth modulo the doubling between depths; a deeper-run token (any quote kind, not only tokens in the closing residue class) is ambiguous between a trailing-backslash close and an inner quote: a structural end closes there only when the rest of the line is line end, closing punctuation, or the validated `; status=<3 digits>` trailer (arbitrary `key=value` tails fail closed so a truncated secret tail cannot leak), and a comma plus a same-depth sibling key closes there only when that sibling key is itself sensitive (so its value is redacted either way). Any other structural continuation or non-sensitive sibling pattern — including the single-escape raw run-3 `abc\\\"` form — fails closed by redacting through the end of the line, and a same-depth quote glued right after a deferred deeper token stays inside the span. A value ending in literal backslashes still closes at its own quote while a literal backslash immediately before an inner quote — including a deeper-run token followed by `}`/`;`/more text or a sibling pattern — stays inside the span. Deeper inner quotes therefore stay inside the redacted span (including a secret such as `abc \\\"def ghij`), unambiguous sibling fields at the same depth and trailing plain fields survive, and the replacement keeps the original escaped quoting. Unquoted values after an escaped key redact through the next `,`/`}`/whitespace even when the line carries no further quote token, a key whose name ends in a literal backslash is accepted when a separator immediately follows its deeper-spelled closing quote, and double-escaped unicode quotes (`\\u0022`/`\\u0027`) are recognized at their full backslash run. A bare sensitive key followed by an escaped-quoted value (`password=\"v\"` inside a JSON-encoded field, or `authorization=\"v\"` / `proxy-authorization=\"v\"` with an optional `Bearer`/`Basic`/`Token`/`Digest` scheme word) uses the same token scan: it closes at the first same-depth quote, keeps later fields in the same text (`host=\"…\" status=503`) intact, and redacts through end of line when the closing quote is missing, such as a record truncated at the 256 KiB write cap. Each backslash run is consumed whole in a single left-to-right pass, so a long run with no trailing quote stays linear instead of stalling the daemon event loop
- Standalone token prefixes (`sk-...`, `ghp_...`/`gho_...`/`ghu_...`/`ghs_...`/`ghr_...`, `github_pat_...`, `AKIA`/`ASIA` AWS key IDs, three-segment JWTs), generic URI `user:pass@` / `:pass@` credentials across any RFC 3986 scheme (e.g., `https://`, `postgres://`, `mysql://`, `redis://`), and stateful multiline PEM/PGP private key blocks (`-----BEGIN ... PRIVATE KEY[ BLOCK]-----` through `-----END ... PRIVATE KEY[ BLOCK]-----`) plus RFC 4716 SSH2 private-key armor (`---- BEGIN SSH2 [ENCRYPTED ]PRIVATE KEY ----` through its `END` marker), including multiple blocks on one line and a new block opened after an `END` marker on the same line, reset on the next timestamped daemon log header. Public-key armor (`SSH2 PUBLIC KEY`, `PGP PUBLIC KEY BLOCK`) and certificates are left untouched, as are lookalike non-secret keys such as `secret_keyboard`, `secret_key_base_count`, `awsSecretKeyId` and `client_secret_id`.

Non-sensitive fields such as `tokens=1500`, `max_tokens=4096`, `maxTokens=4096`, `token_type=opaque`, `password_policy=strict` or `secret_key_base_count=7` remain untouched, because a sensitive token must be followed by `:`/`=` to redact. Accepted trade-off of boundary-free key matching: a key that merely ends in a sensitive token (e.g. `mytoken=abc`, `nextPageToken=abc`) has its value redacted too — over-redaction is the fail-safe direction. Known boundary: unquoted `key=value` rules stop at whitespace so trailing non-sensitive fields on the same log line are preserved (secrets containing spaces must be quoted/JSON-encoded to be redacted in full), and a `512 KiB` tail window that starts mid-PEM block without its `BEGIN` marker cannot retroactively identify prior key lines. An ambiguous deeper-run token before a non-sensitive sibling key — including the single-escape raw run-3 `abc\\\"` form — fails closed by redacting to the end of the line; the sibling field is intentionally dropped in that ambiguous case, because the same bytes can be an inner quote followed by a credential-bearing sibling value.

### 5. SDK Contract

- New `packages/sdk-typescript/src/daemon/logs-types.ts` defines `DaemonLogLevelFilter`, `DaemonLogEntryLevel`, `DaemonLogsUnavailableReason`, `DaemonLogEntry`, `DaemonLogsQuery`, and `DaemonLogsResponse`, re-exported from `@qwen-code/sdk/daemon`, `@qwen-code/sdk`, and `@qwen-code/web-shell/daemon-react-sdk`.
- `DaemonClient.getDaemonLogs(query?, signal?)` sends an authenticated REST `GET /daemon/logs` request using `daemonLogsQuerySuffix(query)`.

### 6. Web Shell UI and Graceful Degradation

- `DaemonLogsViewerCard` mounts directly below `LogsAndStartupCard` inside `data-daemon-section="logs"`, outside the `fullReport?.full` gate so operators can inspect logs even when `detail=full` times out or fails.
- **Collapsed by default, zero polling**: No request is sent until the user clicks **View recent logs**. Collapsing or unmounting aborts any in-flight request.
- **Controls**: Horizontally scrollable level chips (`All` / `INFO` / `WARN` / `ERROR`), debounced/Enter-submittable keyword search with a clear button, manual **Refresh**, and **Copy logs** (`writeClipboardText` + `useCopiedFlash`); Copy is disabled while a request is in flight or while the visible entries came from a different filter than the current one, so a pending filter change can never copy stale levels.
- **Concurrency guard**: Each query aborts the previous `AbortController` and increments a sequence counter so stale responses never overwrite newer filter results.
- **Graceful degradation**:
  - Older daemon `404` or missing client method → friendly unsupported notice (no crash).
  - `403 logs_connection_unsupported`, or `401` from the global auth middleware when the runtime token is missing or wrong → primary-connection/credential notice.
  - `403 log_path_rejected` → safety-verification error notice.
  - `200 { available: false, reason: 'stderr_only' | 'log_unavailable' }` → clear mode/availability notice.
- **Styling & i18n**: Dedicated CSS module using only `--web-shell-text-*` scale tokens (zero raw-px font-size declarations) and an isolated horizontally/vertically scrollable monospace viewport (`max-height: 360px`) safe at `390px` mobile width. Strings live in `daemon-logs-messages.ts` across all 5 locales (`en`, `zh-CN`, `zh-TW`, `ru`, `ar`) with a transcript stub registered in `vite.lib.config.ts`.

## Validation Plan & Acceptance Criteria

- Backend unit tests (`packages/cli/src/serve/routes/daemon-logs.test.ts`): primary/credential `403`, parameter validation `400`, `stderr-only` / missing file `200`, symlink/directory `403`, bounded `512 KiB` UTF-8 tail read, multiline stack parsing, level/literal search, positive/negative redaction + anti-probe search + linear-time ReDoS budget.
- SDK unit tests (`packages/sdk-typescript/test/unit/DaemonClient.logs.test.ts`): REST transport, query encoding, `AbortSignal`, HTTP error code preservation.
- Web Shell unit tests (`DaemonLogsViewerCard.test.tsx`, `daemon-logs-contracts.test.ts`, `raw-px-font-size-ratchet.test.ts`): collapsed zero-request baseline, expand/filter/abort race, clipboard copy, 404/403/`stderr-only` degradation, non-English locale rendering, 5-locale + transcript stub parity, zero raw-px font-size regressions.
- Full workspace build, typecheck, Prettier, Oxlint/ESLint, and real isolated `qwen serve` + Chromium desktop/mobile (`390px`) end-to-end check.
