# Shared Channel Architecture Between Legacy Daemon and Managed Agent

[English](2026-12-18-shared-managed-channel-architecture.md) | [简体中文](2026-12-18-shared-managed-channel-architecture.zh-CN.md)

Status: implemented (Phase 1 — shared ledger store, shared managed channel driver, WeCom/DingTalk protocol extraction, and unified `qwen channel managed <name>` dispatcher; Phase 2 — `ManagedGithubAdapter` and `ManagedEmailAdapter` migration onto `ManagedChannelDriver`, converged driver defaults, and shared `github-protocol.ts` extraction; Phase 3 Slice 1 — `feishu` onboarded as the first net-new platform built directly on the shared three-layer foundation via `feishu-protocol.ts`, `ManagedLedgerStore`, `ManagedChannelDriver`, and the unified CLI dispatcher; Phase 3 Slice 2 — `weixin` onboarded onto the same three-layer foundation via `weixin-protocol.ts`, single-shot non-retrying `getUpdatesOnce`/`sendMessageOnce`, `ManagedWeixinStateStore`, `ManagedWeixinAdapter`, and the unified CLI dispatcher with zero new dependencies; Phase 3 Slice 3 — `qq` (`packages/channels/qqbot`) onboarded directly on the same three-layer foundation via `qq-protocol.ts`, `ManagedLedgerStore`, `ManagedChannelDriver`, and the unified CLI dispatcher with zero new dependencies; Phase 3 Slice 4 — extension plugin channels onboarded through `ChannelPlugin.createManagedAdapter` and dynamic extension adapter resolution in the unified dispatcher; Phase 4 — local single-host `qwen serve --managed --channel <name | all>` supervision using the shared `qwen channel managed <name>` runtime and an isolated persisted loopback internal listener on the local Java control plane).

## Problem

Qwen Code maintains 13 real platform channel packages under `packages/channels/` (`aone`, `dingtalk`, `dws`, `email`, `feishu`, `generic-webhook`, `github`, `gitlab`, `msteams`, `qqbot`, `telegram`, `wecom`, `weixin`). Before this change, only 4 (`email`, `dingtalk`, `github`, `wecom`) were wired to the Managed Agent H5 channel runtime, yet those 4 adapters already accumulated ~8,800 non-test lines of TypeScript because of two distinct layers of duplication:

1. **Per-provider copy-paste of the managed reliability state machine and ledger store.** Each of the 4 managed adapters duplicated atomic tmp+fsync+rename ledger persistence, entry-vs-registration keying, legacy `managed-state.json` archival, `ensureRegistered`, `pending` re-drive with `INSTANCE_SCOPED_REFUSALS` stall/recovery, `pullOutbox` pre-send persistence, receipt settlement, orphan receipt replay, and poll-loop pacing.
2. **Protocol/codec coupling inside `ChannelBase` subclasses.** Platform constants, markdown chunking, URL/credential validation, and inbound frame decoding lived inside heavy `ChannelBase` subclasses, forcing managed adapters to either re-implement them or import the Legacy `ChannelBase` subclass directly (pulling the entire `ChannelBase` dependency tree into the managed path).

Scaling that pattern across the remaining 9 channel packages would create 20,000+ lines of parallel, drift-prone code.

## Why `ChannelBase` Cannot Be Reused Directly for Production Managed Channels

The Legacy daemon path (`ChannelBase`) and the production Managed Agent H5 path have opposite orchestration semantics:

- **Legacy (`ChannelBase`)** drives the model directly via `ChannelAgentBridge`, holding routing tables, per-session queues, streaming card state, pairing stores, slash commands, loops, and channel memory in process memory and local files.
- **Managed (H5)** never drives a model. It stages inbound platform events to disk before submitting them to `/internal/managed-channels/v1` and drains claimed outbound deliveries with a pre-send ledger and explicit `accepted` / `rejected` / `unknown` receipts so restarts never double-admit or double-send.

A bridge adapter (`ManagedChannelBridge implements ChannelAgentBridge`) remains viable only as an optional best-effort compatibility layer (e.g., for single-host local `qwen serve --managed`), never as a replacement for the H5 durable-ledger contract.

## Architecture: Three-Layer Sharing

```text
                ┌──────────────────────────────────────────────┐
                │  Layer 1: Platform Protocol & Codec (shared) │
                │  - Credential/URL validation & constants     │
                │  - Markdown chunking & outbound send helpers │
                │  - Raw frame identity/text decoding          │
                │  (Zero dependency on ChannelBase)            │
                └──────────────┬────────────────┬──────────────┘
                               │                │
         ┌─────────────────────▼────┐      ┌────▼──────────────────────────┐
         │ Layer 2a: Daemon Adapter │      │ Layer 2b: ManagedChannelDriver │
         │ extends ChannelBase      │      │ + ManagedLedgerStore           │
         │ (streaming, pairing,     │      │ (shared in channel-base for    │
         │  commands, loops, memory)│      │  all managed channel adapters) │
         └──────────────────────────┘      └───────────────────────────────┘
```

### Layer 1: Shared Platform Protocol Modules (Zero `ChannelBase` Dependency)

Each channel package places protocol constants, URL/config validation, markdown chunking/sending helpers, and frame decoding into a lightweight `<platform>-protocol.ts` module that does not import `ChannelBase`:

- `packages/channels/wecom/src/wecom-protocol.ts` — shared by `WeComChannel` (Daemon), `managed-wecom-deps.ts`, and `ManagedWecomAdapter` (`WECOM_AUTHENTICATION_TIMEOUT_MS`, `WECOM_MARKDOWN_CHUNK_BYTES`, `WECOM_MARKDOWN_MAX_CHUNK_BYTES`, `isSecureWeComWsUrl`, `createWeComSdkLogger`, `splitWeComMarkdown`, `sendWeComMarkdownChunks`, `extractWeComInboundIdentity`, `extractWeComTextFrameContent`).
- `packages/channels/dingtalk/src/dingtalk-protocol.ts` — shared by `DingtalkChannel` (Daemon, which re-exports the constants for backward compatibility), `managed-dingtalk-deps.ts`, and `ManagedDingtalkAdapter` (`TOKEN_API`, `ROBOT_MESSAGE_HOSTS`, `PERMANENT_TOKEN_ERROR_CODES`, `extractDingtalkString`, `extractDingtalkTextContent`). Managed DingTalk deps no longer import `DingtalkAdapter.ts`.
- `packages/channels/github/src/github-protocol.ts` — shared by `GithubChannel` (Daemon), `managed-github-deps.ts`, and `ManagedGithubAdapter` (`MAX_TIMER_DELAY_MS`, `SECONDARY_RATE_LIMIT_MESSAGE`, `REPOSITORY_FULL_NAME_RE`, `GithubRequestError`, `parseRateLimitCount`, `rateLimitRemaining`, `isRateLimitAnswer`, `rateLimitWaitHintMs`, `isWatchPassAbortError`).
- `packages/channels/feishu/src/feishu-protocol.ts` — shared by `FeishuChannel` (Daemon), `managed-feishu-deps.ts`, and `ManagedFeishuAdapter` (`FEISHU_API_BASE_URL`, `FEISHU_ID_RE`, `FEISHU_API_TIMEOUT_MS`, `FeishuMessageEvent`, `extractFeishuSenderId`, `extractFeishuTextContent`, `isDefinitiveFeishuHttpStatus`, `FEISHU_INVALID_TOKEN_CODES`, `FEISHU_RATE_LIMIT_CODES`, `FEISHU_PERMANENT_AUTH_CODES`), alongside the already-shared `markdown.ts` chunk/card helpers.
- `packages/channels/weixin/src/weixin-protocol.ts` — shared by `monitor.ts` / `api.ts` (Daemon), `managed-weixin-deps.ts`, and `ManagedWeixinAdapter` (`WEIXIN_ILINK_PROTOCOL_VERSION`, `WEIXIN_GET_UPDATES_PATH`, `WEIXIN_SEND_MESSAGE_PATH`, `WEIXIN_TEXT_CHUNK_LIMIT`, `WEIXIN_API_TIMEOUT_MS`, `WEIXIN_SESSION_EXPIRED_ERRCODE`, `WEIXIN_POLL_TIMED_OUT`, `WEIXIN_TRANSIENT_ERRCODES`, `buildWeixinBaseInfo`, `parseWeixinJsonObject`, `isWeixinSessionExpiredResponse`, `extractWeixinInboundText`, `splitWeixinText`, `deriveWeixinAccountId`, `isValidWeixinBaseUrl`, `isDefinitiveWeixinSendFailure`), alongside the zero-`ChannelBase` `api.ts` single-shot primitives (`getUpdatesOnce`, `sendMessageOnce`), `accounts.ts`, and `send.ts` (`markdownToPlainText`).
- `packages/channels/qqbot/src/qq-protocol.ts` — shared by `QQChannel` (Daemon), `api.ts`, `managed-qq-deps.ts`, and `ManagedQqAdapter` (`QQ_TOKEN_URL`, `QQ_API_HOST`, `QQ_SANDBOX_HOST`, `QQ_API_TIMEOUT_MS`, `QQ_OPENID_RE`, `QQ_MESSAGE_CHUNK_LIMIT`, `QQ_GROUP_AND_C2C_INTENT`, `QQ_INVALID_TOKEN_CODES`, `QQ_RATE_LIMIT_CODES`, `QQ_TRANSIENT_ERROR_CODES`, `extractQQPrivateTextEvent`, `splitQQText`, `parseQQErrorCode`, `isDefinitiveQQHttpFailure`, `redactQQSecret`).
- `packages/channels/aone/src/aone-protocol.ts` — shared by `AoneChannel` (Daemon), `managed-aone-deps.ts`, and `ManagedAoneAdapter` (`AONE_PAGE_SIZE`, `AONE_MAX_PAGES`, `AONE_DISPATCH_BUDGET`, `AONE_EVENTS_WINDOW_DAYS`, `DEFAULT_AONE_PROMPT_TEMPLATE`, `REPO_PATH_RE`, `normalizeRepos`, `validateAoneConfig`, `localAoneDate`, `renderAonePromptMetadata`, `formatAoneInboundText`), reusing the zero-dependency `a1-client.ts` and `trigger.ts`.
- `packages/channels/msteams/src/msteams-protocol.ts` — shared by `TeamsChannel` (Daemon), `managed-msteams-deps.ts`, and `ManagedTeamsAdapter` (`TEAMS_MAX_REPLY_BYTES`, `TEAMS_CHUNK_BYTES`, `TEAMS_MAX_WEBHOOK_BYTES`, `TeamsDeliveryError`, `splitTeamsText`, `teamsInboundToManagedEvent`, `validateTeamsTargetSnapshot`), reusing `activity.ts` and `ingress.ts` without importing `ChannelBase`.

### Layer 2b: Shared Managed Infrastructure in `@qwen-code/channel-base`

- **`ManagedLedgerStore<TState>`** (`packages/channels/base/src/managed-ledger-store.ts`):
  - Derives entry-scoped lock directories (`managedChannelEntryDir`) and registration-scoped ledger files (`managedChannelLedgerFile`), and provides `acquireManagedChannelLock` so new channel packages share one `proper-lockfile` dependency without per-platform lock boilerplate.
  - Implements atomic `wx` + `fsync` + `rename` writes, fail-closed `load()` with distinct read/JSON/schema errors carrying `cause`, `readStrandedLegacy()`, `archiveStrandedLegacy()`, `scanSiblingLedgers()`, `countUnsettledManagedOutbound()`, and `isManagedLegacyLedgerShape()`.
  - Adopted by all nine enabled managed state stores: `wecom`, `dingtalk`, `email`, `github`, `feishu`, `weixin`, `qq`, `aone`, and `msteams`.
- **`ManagedChannelDriver`** (`packages/channels/base/src/managed-channel-driver.ts`):
  - Centralizes shared constants (`MANAGED_CLAIM_BATCH`, `MANAGED_PENDING_LIMIT`, `MANAGED_RECENT_LIMIT`, poll interval bounds, `MANAGED_INSTANCE_SCOPED_REFUSALS`), validation/classification helpers (`isValidManagedCredential`, `resolveManagedPollInterval`, `resolveManagedPrivatePolicy`, `isManagedSenderAllowed`, `isManagedRegistrationRefusal`, `isManagedDeterministicInboundRefusal`, `isManagedDeterministicReceiptRefusal`), and the full control-plane state machine (`ensureRegistered`, `resubmitPending`, `submitPending`, `pullOutbox`, `reportOrphanedOutbound`, `runPollLoop`).
  - Exposes narrow outbox hooks (`canClaim`, `canSendSegment`, `onClaimRegistrationRefusal`, `resolveTarget`, `onDeliveryRejected`, `prepareSegment` with rollback, `sendSegment`, `onSegmentOutcome`, `onSegmentReported`), inbound customization hooks (`itemNoun`, `isPendingAllowed`, `policyDropReason`, `recordSettledEvent` with rollback, `onRegisterError`), and an `onOrphanSettled` callback on `reportOrphanedOutbound`, so provider-specific mechanics (DingTalk card progress and webhook eviction, GitHub repo allowlist and `dispatchedComments` cursor, Email SMTP readiness and route `Message-ID` rollback, QQ bounded per-reply `msg_seq` reservation and rollback) plug in without copying the state machine.
  - Behavioral defaults converge to the shared DingTalk/GitHub disk-resilience posture (`formatPersistErrorWithCause`, `rollbackOnSettlePersistFailure`, `containRefusalPersistFailure` default `true`; `logFreshStallReset`, `latchRegistrationErrors`, `containTransientOrphanRefusal` default `false`), so DingTalk and GitHub pass zero behavioral flags while WeCom keeps its explicit overrides.
  - Only the symbols the provider packages consume are re-exported from the package barrel; internal batch bounds, receipt classifiers, and structural record types stay module-local.
  - Adopted across all nine enabled managed adapters: `ManagedWecomAdapter`, `ManagedDingtalkAdapter`, `ManagedGithubAdapter`, `ManagedFeishuAdapter`, `ManagedWeixinAdapter` (built on the converged disk-resilience defaults plus `containTransientOrphanRefusal: true`, `latchRegistrationErrors: true`, and `claimBatchSize: 1` so deliveries are claimed and sent one at a time and a mid-send `-14` expiry never strands already-claimed deliveries; persisting its own `get_updates_buf` cursor and bounded `contextTokens` map atomically inside the ledger without touching Legacy `cursor.txt` or the Legacy in-memory map, with no per-platform CLI command file), `ManagedQqAdapter` (built on the converged disk-resilience defaults plus `containTransientOrphanRefusal: true` and `latchRegistrationErrors: true`, with no per-platform CLI command file), `ManagedEmailAdapter` (registration, stall re-arm, outbox/send, orphan replay, and shared refusal/policy classifiers; Email keeps its IMAP-rebuilding `submit`/`resubmitPending` and `uidValidity` epoch loop), `ManagedAoneAdapter` (a1 comment polling with durable per-repo baselines/cursors, prompt-template metadata, write-once comment creation, and Legacy `groupPolicy`/`groups` sender rules), and `ManagedTeamsAdapter` (SDK-authenticated webhook ingest acknowledged only after durable staging, `ConversationReference` reply snapshots, private/group policy separation, chunked replies via the Microsoft SDK).

### Layer 3: Unified CLI Dispatch and Local Single-Host Supervision

- `packages/cli/src/commands/channel/managed-channel-command.ts` widens `adapterType` to `string` and provides `createManagedChannelDispatcherCommand`.
- `packages/cli/src/commands/channel/managed.ts` exposes `qwen channel managed <name>`, which dispatches by configured `channel.config.type` to the registered adapter spec.
- Existing per-platform commands (`managed-email`, `managed-dingtalk`, `managed-github`, `managed-wecom`) remain intact and share the exact same spec objects.
- Extension plugin channels expose an optional `createManagedAdapter(context)` method on `ChannelPlugin` (`ManagedChannelAdapterContext` / `ManagedChannelRuntime` in `@qwen-code/channel-base`). The unified dispatcher loads enabled extension channel plugins for the resolved workspace (`loadChannelsFromExtensions(cwd)`), then falls back to the loaded plugin's `createManagedAdapter` for channel types not served by built-in specs, passing the channel name, resolved workspace `cwd`, parsed `config`, `rawConfig`, the provider-agnostic `ManagedChannelControlPlane`, and the resolved egress `proxy`. `aone` and `msteams` are enabled in the managed adapter gate and ship their managed adapters inside their own extension packages via `createManagedAdapter`; they still use `ManagedLedgerStore`, `ManagedChannelDriver`, and `acquireManagedChannelLock` from `@qwen-code/channel-base` without adding CLI package dependencies or built-in command files.
- Single-host `qwen serve --managed --channel <name | all>` (in both default `--managed` and `--managed --managed-only` modes) supervises one `qwen channel managed <name>` child per selected channel rather than running a best-effort `ChannelBase` bridge:
  - Preflights channel configs and verifies every selected channel type is supported on the managed path (built-in enabled adapter or loaded extension with `createManagedAdapter`) before booting Java/Harness, failing closed on unknown or unsupported types (such as outbound-only `generic-webhook`).
  - Persists an isolated loopback `internalPort` in `state.json` on demand (`requireInternalPort: true`, backward-compatible with existing `state.json` files) so `qwen.managed-agent.channels.enabled=true` and `qwen.managed-agent.internal-server.port` stay stable across restarts (preserving `HttpManagedChannelControlPlane.destinationKey` and durable channel ledgers), and routes all `/internal/**` consumers (Session Store, Hosted Harness, Runtime Broker, local ops status probe, and managed channels) to `http://127.0.0.1:${internalPort}` while blocking `/internal/managed-channels` on the public front door.
  - Binds each channel's canonical directory to a Managed Workspace via `/api/agent/web-shell/v1/workspaces/create` (`localPath`), caching only successful admissions per canonical directory; fails closed when an explicit channel `cwd` or `--workspace` cannot be imported and falls back to the bootstrapped default Managed Workspace only for that channel when neither was explicitly provided (or in `--managed-only` without an explicit channel `cwd`), so a fallback never leaks to another channel pointing at the same directory.
  - Never forwards `channelSelection` to the legacy Local Daemon front door (single-owner invariant), scrubs database and control-plane secrets from channel child environments while preserving the user's `QWEN_HOME`, passes each child a `--channel-id` derived deterministically from the configured name when the name falls outside the managed channel ID rules (`[A-Za-z0-9._:@+-]{1,128}`) while keeping the original name for config lookup and readiness reporting, waits for each child's startup readiness marker, restarts post-ready crashes with bounded backoff, and stops channel children on shutdown before stopping Harness and Java so every adapter cleanly calls `/disconnect`.

## Constraints and Invariants

- All existing file paths, ledger filenames, error messages, and wire contracts with the Java control plane remain unchanged (zero Java changes required).
- Pre-send ledger persistence and rollback on persist failure remain mandatory before every provider send.
- Re-claiming a `partial` delivery consults the outbound ledger first: a segment that already has a recorded ledger entry replays its receipt (or settles `unknown` when no receipt was recorded) instead of sending the message again.
- Lock ownership loss (`ownershipLost`) and WeCom server kicks (`displaced`) continue to prevent post-loss writes and channel row deregistration.

## Validation Plan and Acceptance Criteria

- `@qwen-code/channel-base` unit tests cover `ManagedLedgerStore` and `ManagedChannelDriver` directly.
- Full unit test suites pass with zero behavior regressions across `@qwen-code/channel-wecom`, `@qwen-code/channel-dingtalk`, `@qwen-code/channel-email`, `@qwen-code/channel-github`, `@qwen-code/channel-feishu`, `@qwen-code/channel-weixin`, `@qwen-code/channel-qqbot`, and `@qwen-code/qwen-code` channel CLI commands.
- `npm run build`, `npm run typecheck`, and `npm run lint` pass cleanly.

## Follow-up Work

1. Extract shared protocol/client modules for remaining platforms (`telegram`, `gitlab`, `dws`) before wiring them to `ManagedChannelDriver` and `qwen channel managed <name>`; `generic-webhook` is outbound-only and should stay outside the bidirectional managed runtime.
2. (Implemented in Phase 4) Local single-host `qwen serve --managed --channel <name | all>` now supervises `qwen channel managed <name>` children against the local Java control plane's isolated internal listener, preserving the full durable-ledger H5 contract instead of falling back to a best-effort `ChannelBase` bridge.
