# Channel Adapters

## Overview

`packages/channels/` contains the **IM channel adapters** that turn a chat platform's incoming message into an agent prompt and send the agent response back to the chat platform. Four concrete channels ship today: DingTalk, WeChat (Weixin), Telegram, and Feishu. They share a base layer (`packages/channels/base/`) and an adapter-facing `ChannelAgentBridge` contract.

There are two current host modes:

- `qwen channel start [name]` is the standalone ACP-backed channel service. It passes adapters an `AcpBridge` implementation of `ChannelAgentBridge`.
- `qwen serve --channel <name>` and `qwen serve --channel all` are experimental daemon-managed modes. Named selections are grouped by owning workspace and `qwen serve` starts one out-of-process worker per owning runtime; each worker connects to the daemon through the SDK and adapters receive a `DaemonChannelBridge`-backed `ChannelAgentBridge` facade. `--channel all` remains a primary-only selection.

In daemon-managed mode, each channel maps inbound chat traffic to daemon sessions under a configurable `SessionScope` (`user`, `chat_thread`, or `single`). The legacy Channel value `thread` remains readable and editable for existing configurations, but new Web Shell configurations do not offer it; this is separate from the daemon bridge's own `single`/`thread` session creation knob. With `sessionScope: "user"` and `multiSession: true`, `ChannelBase` adds a persisted named-session catalog keyed by channel, chat, and sender while `SessionRouter` keeps the selected session as its compatibility route. Exact named-session loads never use the legacy load-or-replace path. A named turn reserves its exact session before asynchronous preparation and remains bound after later selection changes without rebinding the compatibility route. Named tasks can run concurrently, `/session cancel [<name>]` targets only the verified active prompt, and bare text permission commands consider only the selected task. `/session new <name> --worktree` additionally requests daemon-managed Git worktree isolation. The daemon returns the canonical worktree path plus `worktreeState: "persisted-v1"`; the bridge validates that attestation before recording any route, and reattach repeats the same check. Named turns also capture a delivery-only task source label: direct messages use `[task]`, groups use `[sender · task]`, and exact text permission prompts include the request ID. The label is not added to the model response or transcript. The adapter delegates to `DaemonChannelBridge`, which delegates to the SDK's `DaemonSessionClient` (see [`13-sdk-daemon-client.md`](./13-sdk-daemon-client.md)). Every named channel must resolve to one registered, trusted workspace. The worker uses that runtime's canonical cwd, `QWEN_DAEMON_WORKSPACE`, and environment overlay; ownership resolution never falls back to primary.

### Webhook-triggered channel tasks

Webhook-triggered tasks are hosted by `qwen serve` and executed inside the daemon-managed channel worker. The HTTP route validates the source and forwards a `ChannelWebhookTask` to the worker over IPC. The worker calls `ChannelBase.runWebhookTask()`, so adapters do not implement webhook parsing.

Adapters still participate through proactive send support: `supportsProactiveSend()` tells the host whether a channel can send without an inbound message, `supportsProactiveTarget()` handles delivery limits for specific target shapes, and `pushProactive()` carries the outbound content.

## Responsibilities

- Receive inbound messages from the channel's native transport (DingTalk WebSocket stream, WeChat HTTP long-poll, Telegram Bot long-poll, Feishu WebSocket or HTTP webhook).
- Resolve `(senderId, groupId?)` into a daemon session via `DaemonChannelSessionFactory`.
- Forward the user message as a daemon prompt and stream the response back as outbound chat messages, possibly chunked.
- Render permission requests as chat-native prompts when interactive; otherwise auto-approve according to `ChannelConfig.approvalMode`.
- Apply sender gating (allowlists / denylists), group gating, and content normalization (markdown / HTML per channel).

## Architecture

### `DaemonChannelBridge` (shared base, `packages/channels/base/src/DaemonChannelBridge.ts`)

```ts
class DaemonChannelBridge extends EventEmitter {
  constructor(opts: {
    cwd: string;
    sessionFactory: DaemonChannelSessionFactory;
    modelServiceId?: string;
    sessionScope?: SessionScope;
  });
  newSession(cwd: string, options?: { worktree?: {} }): Promise<string>;
  loadSession(sessionId: string, cwd: string): Promise<string>;
  prompt(sessionId: string, text: string, options?): Promise<string>;
  cancelSession(sessionId: string): Promise<void>;
  stop(): void;
}
```

Holds daemon session clients keyed by daemon `sessionId`; `ChannelBase` and `SessionRouter` decide which inbound chat target maps to that session. Each attached session has:

- A `DaemonChannelSessionClient` (shape of `DaemonSessionClient` minus channel-irrelevant methods).
- A live SSE consumer pump.
- A debounced prompt assembler (for adapters that fragment user input across multiple inbound messages).
- An auto-approve policy per request.

Events emitted: `textChunk`, `toolCall`, `sessionUpdate`, `permissionRequest`, `permissionResolved`, `modelSwitched`, `modelSwitchFailed`, `sessionDied`, `promptComplete`, and `error`. Channel adapters wire these into platform-native APIs.

### `ChannelBase` (`packages/channels/base/src/ChannelBase.ts`)

Abstract base every adapter extends:

```ts
abstract class ChannelBase {
  abstract connect(): Promise<void>;
  abstract sendMessage(chatId: string, text: string): Promise<void>;
  abstract disconnect(): void;
  handleInbound(envelope: Envelope): Promise<void>; // → SessionRouter.resolve + bridge.prompt
}
```

All internal message delivery routes through `sendThreadMessage(chatId, threadId, text, sourceLabel)`. The default implementation falls through to `sendMessage(chatId, attributedText)`, ignoring `threadId`. Polling, rich-card, media, streaming, and platform-splitting adapters override the boundary so the optional plain-text source label is escaped for the platform and repeated on every independently visible object without mutating raw response state.

Handles common cross-cutting concerns: sender gating (allowlist / denylist), group gating, inbound debounce.

### Per-channel adapters

| Adapter         | File                                                | Transport                                              | Notes                                                                                                                                         |
| --------------- | --------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| DingTalk        | `packages/channels/dingtalk/src/DingtalkAdapter.ts` | DingTalk Stream SDK WebSocket                          | Sends via `sessionWebhook` POST; media images downloaded via DT API, base64 in envelope.                                                      |
| WeChat (Weixin) | `packages/channels/weixin/src/WeixinAdapter.ts`     | iLink Bot HTTP long-poll                               | Sends via proprietary `sendText` / `sendImage` API; typing indicators.                                                                        |
| Telegram        | `packages/channels/telegram/src/TelegramAdapter.ts` | Telegram Bot API long-poll (grammy)                    | Sends HTML chunks via `sendMessage`.                                                                                                          |
| Feishu          | `packages/channels/feishu/src/FeishuAdapter.ts`     | Feishu/Lark Stream WebSocket (default) or HTTP webhook | Sends via Lark SDK as interactive cards; webhook mode requires `encryptKey` for HMAC signature verification.                                  |
| GitHub          | `packages/channels/github/src/GithubAdapter.ts`     | GitHub Notifications API polling (`@octokit/rest`)     | Extends `PollingChannelBase`; cursor-based comment window dedup; posts comments via Issues API.                                               |
| GitLab          | `packages/channels/gitlab/src/GitlabAdapter.ts`     | GitLab Todos API polling (`@gitbeaker/rest`)           | Extends `PollingChannelBase`; dispatches `todo.body` directly; `action_prompt_template` config drives event filtering and metadata rendering. |
| Email           | `packages/channels/email/src/email-channel.ts`      | IMAP polling + SMTP over TLS                           | Sender-scoped threads; durable admission claims; restricted reply/proactive recipients.                                                       |

Each adapter implements:

1. Inbound transport (subscribe / poll for messages).
2. Envelope construction (`{ senderId, groupId?, text, media?, raw }`).
3. Sender / group gating (delegates to `ChannelBase`).
4. Outbound serialization (markdown → HTML / WeChat-native / DingTalk-native).
5. Lifecycle (start / shutdown).

### Adapter matrix

| Adapter      | Transport                       | Identity                                                 | Permission UX                       | Auto-approve config                               |
| ------------ | ------------------------------- | -------------------------------------------------------- | ----------------------------------- | ------------------------------------------------- |
| **DingTalk** | WebSocket stream                | `senderStaffId` (+ optional `conversationId` for groups) | Inline buttons via DT markdown      | `ChannelConfig.approvalMode = 'auto' \| 'prompt'` |
| **WeChat**   | HTTP long-poll                  | `senderWxid` (+ optional `groupWxid`)                    | Text-only prompts with reply tokens | Same                                              |
| **Telegram** | Bot API long-poll               | `from.id` (+ optional `chat.id` for groups)              | Inline keyboard buttons             | Same                                              |
| **Feishu**   | WebSocket stream / HTTP webhook | `sender.open_id` (+ optional `chat_id` for groups)       | Interactive card buttons            | Same                                              |
| **GitHub**   | Notifications API polling       | Numeric `user.id` (immutable; login resolved at connect) | Error comment + re-mention          | `groups["*"].senders: 'allowlist' \| 'open'`      |
| **GitLab**   | Todos API polling               | `author.username` (lowercased)                           | Log + re-mention                    | `groups["*"].senders: 'allowlist' \| 'open'`      |

> **Note:** The "Permission UX" column describes each platform's native affordance, but none is wired up yet — `AcpBridge.requestPermission` currently auto-approves every request (`packages/channels/base/src/AcpBridge.ts`), and `ChannelConfig.approvalMode` is declared but not yet read. Interactive approval is planned (Phase 5).

## Workflow

### Inbound prompt

```mermaid
sequenceDiagram
    autonumber
    participant CH as Channel platform
    participant AD as Channel adapter
    participant CB as ChannelBase
    participant BR as DaemonChannelBridge
    participant SC as DaemonChannelSessionClient
    participant D as Daemon

    CH-->>AD: inbound message
    AD->>AD: build Envelope { senderId, groupId?, text, media? }
    AD->>CB: handleInbound(envelope)
    CB->>CB: sender / group gating
    CB->>CB: SessionRouter.resolve(...) → sessionId
    CB->>BR: prompt(sessionId, promptText, attachments?)
    BR->>SC: session.prompt({...})
    SC->>D: POST /session/:id/prompt
```

### SSE-driven outbound

```mermaid
sequenceDiagram
    autonumber
    participant D as Daemon
    participant SC as DaemonChannelSessionClient
    participant BR as DaemonChannelBridge
    participant CB as ChannelBase
    participant AD as Channel adapter
    participant CH as Channel platform

    D-->>SC: SSE: session_update (agent_message_chunk)
    SC-->>BR: DaemonEvent
    BR-->>CB: emit 'textChunk' -> onResponseChunk (default no-op)
    BR-->>CB: prompt() resolves with the full response
    CB->>AD: sendThreadMessage(chatId, threadId, full response, sourceLabel)
    AD->>CH: sendText / sendMessage / sendChunk
```

### Permission auto-approve

```mermaid
sequenceDiagram
    autonumber
    participant D as Daemon
    participant SC as DaemonChannelSessionClient
    participant BR as DaemonChannelBridge
    participant AD as Channel adapter

    D-->>SC: SSE: permission_request
    SC-->>BR: DaemonEvent
    alt config.approvalMode == 'auto'
        alt daemon advertises session_permission_vote
            BR->>SC: session.respondToSessionPermission({...})
        else host does not advertise it
            BR->>SC: session.respondToPermission({...})
        end
    else 'prompt'
        BR-->>AD: emit 'permissionRequest' (renders chat-native UI)
        AD->>BR: user picks option → respondToPermission
    end
```

## State & Lifecycle

- `DaemonChannelBridge` lives for the lifetime of the channel adapter; sessions inside it live according to the configured `SessionScope`.
- Each active session reconnects automatically if SSE drops — `DaemonSessionClient.events()` tracks `lastSeenEventId` so replay is correct.
- `shutdown()` closes every active session and the underlying transport (the channel's WebSocket / long-poll).
- DingTalk's WebSocket stream supports server-push; WeChat's long-poll requires a backoff strategy on idle responses; Telegram's long-poll has a built-in `timeout` parameter.

### Runtime selection and settings reload

The long-lived `ChannelWorkerManager` owns the committed daemon selection and workspace-grouped supervisors. An explicit `--channel` selection takes precedence and remains fail-fast. On a flagless boot, every trusted registered workspace's own `serve.channels` setting is restored; this dynamically loads the channel runtime, reserves the service pidfile, resolves workspace ownership, and starts the selected workers. The workspace that listed a name breaks an otherwise ambiguous ownership tie, and an unresolvable name a non-primary workspace contributed is dropped with a log rather than failing the whole restore. `all` stays primary-only. A trusted non-primary workspace registered after boot restores its own names once per daemon run — not again when it is removed and registered back, nor when its trust is re-materialized — and not at all under an explicit `--channel` selection, which later registrations never extend, nor after `DELETE /workspace/channel` stopped hosting, nor while a boot restore declined for a channel-service lease conflict stands (even after the holder's record disappears; the transient "already starting" race is not latched), until a `PUT /workspace/channel` commits again or the daemon restarts. Registration does not wait for that restore, which adds the workspace's names to the committed selection in one change, one late restore at a time. Without any of these sources — an explicit `--channel`, a boot-time `serve.channels` restore, or the registration of a workspace that configures its own `serve.channels` — the first strict-gated `PUT /workspace/channel` performs lazy initialization. `GET /workspace/channel` reads the manager snapshot and `DELETE /workspace/channel` stops it idempotently. SDK helpers are `getChannelWorkerControl()`, `setChannelWorkerSelection()`, and `stopChannelWorker()`; the CLI entry is `qwen channel set` plus remote `status` and `stop` variants.

Stored startup names must be non-empty, have no leading or trailing whitespace, and contain no unsafe control or invisible characters. Invalid entries are skipped individually and logged by array index; the daemon neither trims them into another instance name nor rewrites the settings. Worker arguments use `--channel=<value>`, which keeps a leading dash inside the name. Channel management continues to report persisted startup settings and actual runtime state.

An invalid startup field or a validation or lease error before workers start skips the automatic restore and logs its `serve.channels` source without discarding unrelated settings. After a worker startup fails, the daemon continues only if cleanup succeeds. A settings-driven restore is enqueued on the control lane and settles in the background, so runtime readiness is published before adapters connect and the global runtime startup timeout does not bound it; the supervisor's own `startupTimeoutMs` still does. Unconfirmed worker stops follow the existing startup-failure path, and the service lease stays held while worker termination is unconfirmed. An explicit `--channel` boot keeps the synchronous path and the global runtime startup timeout. Inspect the daemon log for skipped or failed restore attempts.

The daemon reads channel settings from `settings.json` when each worker starts (`packages/cli/src/commands/channel/daemon-worker.ts` → `loadSettings` → `loadChannelsConfig`). `POST /workspace/channel/reload` re-reads those settings and force-reconciles the committed selection. All lifecycle mutations share one FIFO lane. Unchanged workspace groups survive ordinary selection replacement; changed groups stop and start sequentially while the serve-owned PID lease remains held.

If a replacement fails, newly started workers are stopped and old workers are restored before the request returns. A supervisor that cannot observe exit after SIGTERM and SIGKILL retains its child reference and fails stop; the manager keeps the PID lease and never starts a second worker. Webhook configuration and routing change only when selection commit succeeds. Runtime selections are process-local and disappear on daemon restart.

Adapter `connect()` failures are reported separately from worker lifecycle errors. The worker starts every configured adapter's `connect()` concurrently, then reports each bounded, credential-redacted failure over startup IPC one at a time, waiting for the supervisor acknowledgement before sending the next report; a fast failure is therefore reported without waiting for a slower sibling to connect. Connected channels are published in configured order regardless of completion order. A partially connected worker remains running and exposes `startupFailures` in its snapshot. If every adapter in a dynamic attempt fails, the `502 channel_worker_start_failed` response carries workspace-annotated attempted failures while `state` reflects the rollback result; subsequent GET responses do not retain the attempt. Explicit `--channel` boot with no connected adapter remains fail-fast. A settings-derived startup failure is logged and allows the daemon to continue after cleanup succeeds; it settles in the background and is not subject to the global runtime startup timeout. The optional adapter `code` is diagnostic only, and the current `phase` is `connect`.

An explicit `DELETE /workspaces/:workspace/channels/:name` can also converge a Channel whose configuration is missing from the workspace's resolved settings scope; this extension of the `DELETE` contract is advertised under the `channel_delete_config_loss_convergence` capability tag. Convergence requires that the merged settings view the Worker resolves (system + user + workspace scopes) no longer holds a valid configuration entry for the Channel — an entry the read view filters out, such as a legacy scalar value, runs nothing and counts as lost. The runtime must then be settled and either silent about the Channel (no committed selection and no Worker) or confirm exactly one committed Worker owner in the selected Workspace; when an owner exists it is stopped before the persisted startup selection held in that scope is removed. The merged view is re-read after the stop, so a configuration that reappears in another scope during it fails with `channel_settings_conflict` instead of converging. A startup selection persisted in another scope (for example the primary workspace's file) is not removed. A Channel whose configuration the merged view still holds in a scope the selected Workspace's channel settings scope does not own — one configured only at user scope while the selected Workspace is a project directory — reports `channel_instance_not_found` with the runtime left untouched; a Workspace whose directory is the user's home directory resolves its channel settings scope to the shared user file, so a user-scope Channel is configured there and an explicit `DELETE` removes it. A Worker manager still starting or reconciling reads as silent without being it, so a delete arriving mid-transition is rejected with `channel_service_conflict` and can be retried once the manager settles; unknown, ambiguous, uncommitted or foreign runtime ownership is rejected the same way. Revision checks and Worker stop failures still apply. If configuration, startup selection, and runtime are all absent, deletion is idempotent. Reading a missing configuration does not trigger cleanup. Remaining committed Channels must still resolve through the existing manager reconciliation; if another selected Channel also lost its configuration, deletion can fail without converging the target. When two selected Channels have both lost their configuration, each `DELETE` fails `channel_workspace_mismatch` naming the other; stopping all Channel hosting first (`DELETE /workspace/channel`) lets both deletions converge.

## Dependencies

- `packages/channels/base/` — `ChannelBase`, `PollingChannelBase`, `DaemonChannelBridge`, `types.ts` (`ChannelConfig`, `Envelope`, `SessionScope`, `ChannelPlugin`).
- `packages/sdk-typescript/src/daemon/` — `DaemonSessionClient` and friends.
- Per-channel SDKs: `@dingtalk/stream` (DingTalk), proprietary iLink Bot HTTP (Weixin), `grammy` (Telegram), `@octokit/rest` (GitHub polling), `@gitbeaker/rest` (GitLab polling).

## Configuration

`ChannelConfig` (from `packages/channels/base/src/types.ts`):

| Knob                                     | Effect                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionScope`                           | `'user'` (sender + chat), `'chat_thread'` (channel + chatId + threadId), or `'single'` (one shared session per channel). Legacy `'thread'` is preserved when already configured but is not offered for new Web Shell configurations.                                                                                                                                                              |
| `multiSession`                           | Daemon-only named tasks for `sessionScope: 'user'`. The owner catalog is persisted below the workspace/channel state directory; tasks can run concurrently, may opt into per-task Git worktrees, cancellation and permission commands remain exact-task correlated, and results and interactive surfaces identify their source task. Webhooks, group-history backfill, and loops remain excluded. |
| `approvalMode`                           | `'auto'` (auto-respond) / `'prompt'` (render UI).                                                                                                                                                                                                                                                                                                                                                 |
| `allowlist?: string[]`                   | Sender ids allowed; missing = open.                                                                                                                                                                                                                                                                                                                                                               |
| `denylist?: string[]`                    | Sender ids denied.                                                                                                                                                                                                                                                                                                                                                                                |
| `daemon: { baseUrl, token?, clientId? }` | Forwarded to `DaemonChannelSessionFactory`.                                                                                                                                                                                                                                                                                                                                                       |

Channel-specific keys layer on top (DingTalk: `streamCredentials`; WeChat: `ilinkUrl`, `botId`; Telegram: `botToken`; Feishu: `clientId` (appId), `clientSecret` (appSecret), `verificationToken`, `encryptKey` (webhook mode)).

## Caveats & Known Limits

- **Channels do not directly import `@qwen-code/sdk`.** They go through `ChannelBase` → `DaemonChannelBridge` → `DaemonChannelSessionClient` (which the bridge constructs from the SDK). The indirection lets the bridge swap implementations, such as a test stub, without requiring channel changes.
- **Permission UX is per-channel.** DingTalk uses markdown buttons; WeChat is text-only; Telegram uses inline keyboards; Feishu uses interactive card buttons. (All currently auto-approve via `AcpBridge`; interactive approval is planned.) No common "interactive permission widget" abstraction yet.
- **Auto-approve is a deployment-side decision**, not a daemon-side one. The daemon's `permission_mediation` policy still applies; auto-approve only means the channel responds without prompting the human. Do not combine `auto` with `enforce`-grade workflows.
- **Per-channel rate limits / message-size limits are the adapter's job.** `DaemonChannelBridge` only handles chunking; pushing past WeChat's per-message size or Telegram's flood limit is on the adapter.
- **No DingTalk / WeChat / Telegram / Feishu reverse-call** — channels are one-way (chat → daemon → chat). The IM platform's native push path, such as a DingTalk card callback, is not wired into the bridge yet.

## References

- `packages/channels/base/src/DaemonChannelBridge.ts`
- `packages/channels/base/src/ChannelBase.ts`
- `packages/channels/base/src/types.ts`
- `packages/cli/src/serve/channel-worker-manager.ts` (selection lifecycle + serialization)
- `packages/cli/src/serve/channel-worker-group.ts` (workspace-differential reconcile)
- `packages/cli/src/serve/channel-worker-supervisor.ts` (child supervision)
- `packages/cli/src/serve/routes/workspace-channel-control.ts` (GET/PUT/DELETE/reload resource)
- `packages/channels/dingtalk/src/DingtalkAdapter.ts`
- `packages/channels/weixin/src/WeixinAdapter.ts`
- `packages/channels/telegram/src/TelegramAdapter.ts`
- `packages/channels/plugin-example/` (reference plugin scaffold)
- Channel plugin guide: [`../channel-plugins.md`](../channel-plugins.md).
- SDK reference: [`13-sdk-daemon-client.md`](./13-sdk-daemon-client.md).
