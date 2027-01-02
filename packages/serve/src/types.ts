/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  SERVE_FEATURES,
  type ServeFeature,
  type ServeProtocolVersions,
} from './capabilities.js';
// Import the canonical `PermissionPolicy` union from acp-bridge
// instead of inlining the string literals, so upstream changes
// are compiler-flagged here.
import type { PermissionPolicy } from '@qwen-code/acp-bridge';
import type { DaemonMemoryBudget } from '@qwen-code/acp-bridge/daemonMemoryBudget';
// Type-only, so it is erased before the serve fast-path bundle closure check
// ever sees it. Reused only for the child-heap knob: `memoryPressureMode`
// happens to share the same two values today but is an independent switch, and
// aliasing them would couple whichever one gains `enforce` first to the other.
import type { ChildHeapMode } from '@qwen-code/acp-bridge/childHeapPolicy';
import type {
  AuthType,
  ModelWireApi,
  InputModalities,
  MemoryProjectScope,
} from '@qwen-code/qwen-code-core';

/**
 * Stage 1 daemon mode shape.
 *
 * `http-bridge` (Stage 1): production attempts to preheat the primary
 *   `qwen --acp` child and retries on first use after failure; trusted
 *   secondaries start one on demand, while untrusted secondaries do not.
 *   Multiple sessions in one runtime multiplex onto its child via the
 *   agent's native `connection.newSession()` (see
 *   `acp-integration/acpAgent.ts:194`),
 *   sharing the child's process / OAuth / file-cache / hierarchy-memory
 *   parse. The daemon pipes ACP NDJSON over HTTP/SSE. Same-session
 *   multi-client requests serialize through the bridge's per-session
 *   FIFO; cross-session requests on the same channel can run
 *   concurrently (the ACP layer demultiplexes by sessionId).
 * `native` (Stage 2+): in-process multi-session, AsyncLocalStorage; not yet
 *   implemented.
 */
export type ServeMode = 'http-bridge' | 'native';
export type ServeProfile = 'default' | 'hosted-harness';
export type StandbyReplenishMode = 'idle' | 'always' | 'never';

export type ServeChannelSelection =
  | { mode: 'all' }
  | { mode: 'names'; names: string[] };

export interface ServeArgs {
  'backup-config'?: string;
  port: number;
  hostname: string;
  profile: 'default' | 'hosted-harness';
  managed: boolean;
  team?: boolean;
  'managed-only'?: boolean;
  'managed-data-dir'?: string;
  'managed-approval-mode'?: string;
  'reset-local-storage'?: boolean;
  'managed-db-url'?: string;
  'managed-db-username'?: string;
  'managed-db-password'?: string;
  'managed-db-password-file'?: string;
  'managed-web-config'?: string;
  'hosted-harness-capability-digest'?: string;
  token?: string;
  'openai-logging-dir'?: string | string[];
  'max-sessions'?: number;
  'max-total-sessions'?: number;
  'load-admission': boolean;
  'max-pending-prompts-per-session': number;
  'max-connections': number;
  'max-sse-connections'?: number;
  'event-ring-size': number;
  'event-ring-max-bytes': number;
  'compacted-replay-max-bytes': number;
  'max-journal-events'?: number;
  'max-journal-bytes'?: number;
  workspace?: string | string[];
  'conversations-dir'?: string;
  'memory-project-scope'?: MemoryProjectScope;
  'require-auth': boolean;
  'enable-session-shell': boolean;
  'tls-cert'?: string;
  'tls-key'?: string;
  'oauth-config'?: string;
  web: boolean;
  open: boolean;
  'open-with-auth': boolean;
  'token-qr'?: boolean;
  'local-control': boolean;
  'local-control-address'?: string;
  'agent-host-server'?: string;
  'agent-host-workspace-id'?: string;
  join?: string;
  'agent-host-name'?: string;
  'agent-host-allow-http'?: boolean;
  // Read from the kebab-case key only — the camelCase mirror that yargs
  // synthesizes is convenient for handlers but type-confusing here. The
  // handler reads `argv['http-bridge']` directly.
  'http-bridge': boolean;
  'mcp-client-budget'?: number;
  'memory-budget-mb'?: number;
  'memory-pressure-mode'?: 'off' | 'observe';
  'child-heap-mode'?: ChildHeapMode;
  'mcp-budget-mode'?: 'enforce' | 'warn' | 'off';
  'allow-origin'?: string[];
  'allow-private-auth-base-url': boolean;
  'prompt-deadline-ms'?: number;
  'strict-verifier'?: string;
  'experimental-paired-engines': boolean;
  'experimental-managed-agents': boolean;
  'experimental-managed-runtime-worker': boolean;
  'experimental-managed-runtime-auto-local': boolean;
  'experimental-managed-runtime-url'?: string;
  'experimental-managed-runtime-token'?: string;
  'managed-runtime-broker-url'?: string;
  'managed-runtime-broker-require-tls': 'true' | 'false';
  'managed-runtime-broker-token'?: string;
  'writer-idle-timeout-ms'?: number;
  'channel-idle-timeout-ms'?: number;
  'idle-acp-reclaim-after-ms'?: number;
  'initialize-timeout-ms'?: number;
  'session-restore-timeout-ms'?: number;
  'session-reap-interval-ms'?: number;
  'session-idle-timeout-ms'?: number;
  'session-prompt-settled-close-grace-ms'?: number;
  'max-sessions-per-child'?: number;
  'permission-response-timeout-ms'?: number;
  'external-tool-guard-mode': 'off' | 'required';
  'external-tool-guard-endpoint'?: string;
  'external-tool-guard-timeout-ms'?: number;
  'rate-limit'?: boolean;
  'rate-limit-prompt'?: number;
  'rate-limit-mutation'?: number;
  'rate-limit-read'?: number;
  'rate-limit-window-ms'?: number;
  'standby-only'?: boolean;
  'standby-pool-size'?: number;
  'standby-replenish'?: StandbyReplenishMode;
  experimentalLsp?: boolean;
  restoreAskUserQuestion?: boolean;
  channel?: string[];
}

export interface ChannelWebhookConfigSource {
  workspaceCwd: string;
  channelNames?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
}

export interface ServeOptions {
  hostname: string;
  port: number;
  /** Launcher-owned Conversations working root, fixed until daemon restart. */
  conversationsDir?: string;
  /** Runtime OpenAI API log directory forwarded to lifecycle housekeeping. */
  openaiLoggingDir?: string;
  /** Deployment boundary for provider selection and exposed surfaces. */
  profile?: ServeProfile;
  /**
   * Bearer token required on every request. Optional when bound to loopback
   * (developer convenience). On a non-loopback bind with neither this option
   * nor QWEN_SERVER_TOKEN set, runQwenServe generates an ephemeral bearer and
   * prints it once instead of refusing; read it back from
   * `RunHandle.resolvedToken` — the only programmatic channel: the generated
   * value is never written back into `QWEN_SERVER_TOKEN` in the daemon's own
   * environment (spawned channel workers receive it as `QWEN_DAEMON_TOKEN`).
   * An explicitly empty value is a supplied source, not an absent one, and
   * still fails the remote-bind check.
   */
  token?: string;
  /**
   * Print the token-bearing QR even when it would be withheld —
   * an operator-supplied (stable) token on captured (non-TTY) stdout. The
   * default suppression keeps stable credentials out of collected logs; this
   * opt-in declares the log pipeline as trusted as the daemon host. An
   * explicit value (either polarity) wins over the `serve.tokenQr` setting;
   * `undefined` means the flag was omitted and the setting applies. `true`
   * has no effect for generated tokens or interactive terminals, where the QR
   * already prints; `false` suppresses it on every path, including those two
   * — a generated bearer still reaches the operator as its own plain-text
   * line, so the veto costs access to nothing.
   */
  tokenQr?: boolean;
  mode: ServeMode;
  /** Registration capacity, including primary and user scratch workspaces.
   * Defaults to QWEN_SERVE_MAX_WORKSPACES or 256; accepts integers 1..256.
   */
  maxRegisteredWorkspaces?: number;
  /**
   * Per-workspace cap on concurrent live sessions. Once a runtime's
   * `bridge.sessionCount` reaches
   * this, new `POST /session` requests that would spawn fresh sessions
   * return 503. Attaching to an existing session (same workspace under
   * `sessionScope: 'single'`) still works — so an idle daemon doesn't
   * block reconnects from existing users. Defaults to 128; per-session RSS
   * (~30–50 MB) and FD pressure scale with the live count, so size it to the
   * host's headroom. Set to `0` or `Infinity` to disable.
   *
   * This is a fairness and FD lever rather than a memory lever. Sessions
   * shard across their workspace's ACP children (`maxSessionsPerChild`,
   * default 8), and a per-shard RSS high-water mark overflows fresh work to a
   * new child, so per-session RSS is spread across children rather than
   * accumulating in a single heap.
   */
  maxSessions?: number;
  /**
   * Non-negative integer cap on concurrent live sessions across all workspace
   * runtimes. `runQwenServe` defaults to 800 when registration capacity exceeds
   * 25; otherwise it derives the default from the per-workspace cap and startup
   * workspace count when several startup/restored workspaces are present.
   * Direct embeds may leave it unlimited. Dynamic registration does not
   * recompute it. `0` or `Infinity` disables the cap.
   */
  maxTotalSessions?: number;
  /**
   * Load-based admission for fresh child spawns. When enabled (the
   * default), a periodic monitor refuses new sessions with 503
   * `system_overloaded` while host load stays past its enter threshold
   * corroborated by daemon event-loop lag, or while event-loop lag alone
   * is severe; live sessions and the control plane are never gated.
   * `false` disables the monitor entirely.
   */
  loadAdmission?: boolean;
  /**
   * Per-session cap on accepted prompts that have not settled yet.
   * Defaults to 5. `0` or `Infinity` disables the cap.
   */
  maxPendingPromptsPerSession?: number;
  /**
   * Listener-level TCP connection cap (`server.maxConnections`).
   * Defaults to 256 — bounds the raw socket count regardless of
   * session count, so a slow / phantom SSE client can't pin the
   * daemon's FD table even when it isn't holding a live ACP session.
   * `0` (or `Infinity`) disables the cap by leaving
   * `server.maxConnections` unset, which falls back to Node's
   * built-in unlimited default. We avoid actually setting
   * `server.maxConnections = 0` because on Node 22 that causes the
   * listener to refuse EVERY connection.
   * NaN / negative values throw at boot. Independent of
   * `maxSessions` because one session can have many SSE subscribers
   * (default cap 64) plus short-lived REST calls.
   */
  maxConnections?: number;
  /**
   * Admission cap on concurrent long-lived streams (issue #17554): every
   * SSE surface — REST session events, agent session-events, session and
   * workspace generation, artifact-library and side-question streams, the
   * hosted-harness event handler — plus the ACP SSE and WebSocket
   * transports. Long-lived streams share the listener's `maxConnections`
   * quota with short requests; without a separate ceiling a fleet of idle
   * or stalled streams can occupy every listener slot, after which Node
   * closes new sockets at accept time WITHOUT an HTTP response — taking
   * `/health` and the Web Shell down with them. When unset, the cap derives
   * from the effective listener cap (80%, leaving ≥20% headroom for short
   * requests); when the listener cap is disabled the derived cap is
   * disabled too. While the cap is enabled, the pairing listeners
   * (local-control / remote-access) are additionally clamped at 80% of
   * their own 64-socket budget. Streams at the cap are rejected with
   * `503` + `Retry-After` instead of a silent socket close (ACP WebSocket
   * upgrades get a body-less 503 before the upgrade). `0` (or `Infinity`)
   * disables the cap explicitly. NaN / negative values throw at boot.
   */
  maxSseConnections?: number;
  /**
   * Per-session SSE replay ring depth. Threaded into the bridge as
   * `BridgeOptions.eventRingSize` and used at every `new EventBus(...)`
   * construction site. Defaults to 8000. Must be a positive
   * finite integer — `0` / `NaN` / negative fail at boot. Larger
   * rings let clients with longer reconnect gaps replay more history only
   * while the separate `eventRingMaxBytes` budget has room.
   */
  eventRingSize?: number;
  /**
   * Per-session retained SSE ring byte cap, including the latest full commands
   * snapshot. Threaded into `BridgeOptions.eventRingMaxBytes`. Defaults to
   * 8 MiB. Must be a positive safe integer up to 256 MiB, never unlimited.
   */
  eventRingMaxBytes?: number;
  /**
   * Per-session in-memory compacted replay snapshot byte cap. Threaded into
   * `BridgeOptions.compactedReplayMaxBytes`. Defaults to 4 MiB. Must be a
   * positive safe integer; there is no unlimited sentinel.
   */
  compactedReplayMaxBytes?: number;
  /**
   * Per-session BASELINE cap on replay entries retained in the in-flight
   * live journal. Compatible text/thought chunks share bounded entries.
   * Threaded into `BridgeOptions.maxJournalEvents`. Defaults to 10 000.
   * Must be a positive safe integer.
   *
   * Growth semantics: leaving BOTH this and `maxJournalBytes` unset enables
   * adaptive growth — the daemon raises a breaching session's caps within a
   * pool derived from the memory budget. Pinning either one fixes both
   * dimensions at the configured baselines and disables growth entirely.
   */
  maxJournalEvents?: number;
  /**
   * Per-session BASELINE source-event byte cap on the in-flight live
   * journal. Truncation drops whole entries, so the retained tail can be
   * much smaller than the cap. Threaded into `BridgeOptions.maxJournalBytes`.
   * Defaults to 8 MiB. Must be a positive safe integer.
   *
   * Growth semantics: leaving BOTH this and `maxJournalEvents` unset
   * enables adaptive growth — the daemon raises a breaching session's caps
   * within a pool derived from the memory budget. Pinning either one fixes
   * both dimensions at the configured baselines and disables growth
   * entirely.
   */
  maxJournalBytes?: number;
  /**
   * Absolute workspace path this daemon binds as its primary workspace.
   * The CLI parser accepts repeated `--workspace` values to register isolated
   * runtimes, but this public option remains the primary workspace string so
   * existing embeds do not need to understand the internal runtime registry.
   *
   * `POST /session` calls whose `cwd` doesn't canonicalize to this
   * path, or to another registered runtime's canonical workspace, are
   * rejected with `400 workspace_mismatch`. Clients may also omit `cwd` —
   * the route falls back to this primary path.
   *
   * Defaults to `process.cwd()` when omitted.
   */
  workspace?: string;
  /**
   * @deprecated Project memory uses the registered workspace path.
   */
  memoryProjectScope?: MemoryProjectScope;
  /**
   * When true, refuses to boot without a bearer
   * token — even on loopback. Loopback's no-token developer default
   * is convenient for local prototyping but unsafe to ship inside
   * shared dev environments / CI runners / multi-tenant workstations
   * (any local user can hit `127.0.0.1:4170` and drive the agent).
   * `--require-auth` opts the operator into "token mandatory"
   * regardless of bind interface; the global `bearerAuth` middleware
   * then gates every route, including `/health`.
   *
   * Default `false` so existing single-user loopback workflows keep
   * working bit-for-bit. Non-loopback binds already require a token
   * irrespective of this flag.
   */
  requireAuth?: boolean;
  /**
   * Opt in to direct session shell execution. The effective policy also
   * requires either a configured bearer token or trusted-loopback mode, plus
   * a session-bound client id.
   */
  enableSessionShell?: boolean;
  /**
   * Path to a PEM certificate file. When both `tlsCert` and `tlsKey`
   * are set, the daemon serves over HTTPS (`https.createServer`) instead
   * of plain HTTP. Both must be provided together. The main motivation is
   * mobile/cross-device access: browsers only expose secure-context APIs
   * (`getUserMedia` for voice input, WebRTC) over HTTPS or `localhost`, so
   * a LAN IP like `192.168.x.x` needs TLS. Scope is TLS termination only —
   * no auto-generation, no ACME. TLS is orthogonal to the bearer-token
   * auth layer; both still apply on non-loopback binds.
   */
  tlsCert?: string;
  /**
   * Path to a PEM private key file. See `tlsCert` — both must be set
   * together to enable HTTPS.
   */
  tlsKey?: string;
  /**
   * Path to a JSON file containing built-in remote OAuth (GitHub / OIDC /
   * DingTalk / WeChat) configuration. Overrides `QWEN_SERVE_OAUTH_CONFIG` and
   * `serve.oauth` in operator-owned settings.
   */
  oauthConfig?: string;
  /**
   * Serve the built Web Shell SPA at the daemon root (default true). Set
   * false (the CLI's `--no-web`) for an API-only daemon. No effect when the
   * Web Shell assets aren't present in the build.
   */
  serveWebShell?: boolean;
  /**
   * Cap on live MCP clients spawned inside the
   * ACP child for the bound workspace. When set, the daemon
   * forwards `QWEN_SERVE_MCP_CLIENT_BUDGET` to the child's env so
   * core's `McpClientManager` picks it up. Combined with
   * `mcpBudgetMode`:
   *   - `warn` (default when budget set): no refusal, snapshot
   *     surfaces `status: 'warning'` at >=75% of budget.
   *   - `enforce`: connects past the cap are refused, per-server
   *     cell shows `disabledReason: 'budget'`, deterministic by
   *     `Object.entries(mcpServers)` declaration order.
   *   - `off`: no accounting-driven enforcement (the implicit
   *     default when no budget is configured).
   *
   * Positive integer required; non-positive / NaN values throw at
   * boot.
   */
  mcpClientBudget?: number;
  /**
   * Enforcement mode for `mcpClientBudget`.
   * Boot rejects `enforce` without a budget; otherwise resolves to
   * `warn` when budget set / `off` when budget unset.
   */
  mcpBudgetMode?: 'enforce' | 'warn' | 'off';
  /**
   * Whether the daemon advertises the
   * `mcp_workspace_pool` + `mcp_pool_restart` capability tags.
   */
  mcpPoolActive?: boolean;
  /**
   * Total memory budget in MB for the whole daemon process tree — the root
   * plus every `qwen --acp` child it spawns. When unset, derived as half of
   * the cgroup-constrained or host memory.
   *
   * `childHeapMode: 'admit'` limits child starts using the modeled slot count;
   * `observe` only reports the partition. Experimental `enforce` also applies
   * the fixed modeled old-space ceiling to each managed child. It does not
   * bound total process RSS.
   */
  memoryBudgetMb?: number;
  /**
   * Whether the daemon derives and acts on a memory-pressure level.
   *
   * `observe` (default) reports the level alongside the raw figures, raises
   * a status issue when it leaves `normal`, and at `hard` / `critical`
   * pressure releases eligible detached-retention entries through the child's
   * conditional-close guard (attached sessions and reported background work
   * remain protected; there is no general heap reduction). `off` still reports
   * the figures, but suppresses both the issue and this targeted reclamation,
   * leaving the daemon's overall `status` rollup unchanged.
   *
   * There is deliberately no `enforce` general heap-reduction mode; an
   * unrecognized value fails boot rather than silently downgrading.
   */
  memoryPressureMode?: 'off' | 'observe';
  /**
   * Whether the daemon models a per-child heap partition of the budget.
   *
   * `observe` (default) computes the partition and counts the spawns it would
   * have refused; nothing is applied. `admit` enforces only the child count,
   * retaining the legacy heap arguments. Experimental `enforce` also applies
   * the fixed modeled old-space ceiling to each managed child. A zero refusal
   * count does not prove the workload fits that ceiling. `off` models nothing.
   */
  childHeapMode?: ChildHeapMode;
  /**
   * Resolved once at boot by `runQwenServe` for journal growth and the child
   * policy, and reported under `limits.memory` on `GET /daemon/status`.
   * Not an operator input.
   */
  daemonMemoryBudget?: DaemonMemoryBudget;
  /**
   * Required external pre-execution policy for managed ACP tools. Omitted
   * means fully off. The token remains daemon-local and is never forwarded to
   * the ACP child or any executor environment.
   */
  externalToolGuard?: {
    mode: 'required';
    endpoint: string;
    token: string;
    timeoutMs?: number;
  };
  /**
   * Cross-origin allowlist for browser clients
   * deployments.
   */
  allowOrigins?: string[];
  /**
   * Allow auth provider baseUrl values that point at localhost/private
   * networks. Off by default because the daemon exposes this as an HTTP
   * mutation; local development can opt in explicitly for local model
   * endpoints.
   */
  allowPrivateAuthBaseUrl?: boolean;
  strictVerifier?: string;
  /**
   * Server-side wallclock cap on a single
   * `POST /session/:id/prompt` from receipt to completion.
   */
  promptDeadlineMs?: number;
  /**
   * Build every ordinary workspace runtime's Bridge with paired Legacy and
   * Managed engines. No Managed engine exists for these hosts yet, so new
   * sessions run on Legacy with a durable owner and Managed owners are
   * refused on restore.
   */
  experimentalPairedEngines?: boolean;
  /** Mount the experimental resident Managed Gateway and Tool Runtime path. */
  experimentalManagedAgents?: boolean;
  /** Expose the private authenticated Tool-only Runtime worker protocol. */
  experimentalManagedRuntimeWorker?: boolean;
  experimentalManagedRuntimeAutoLocal?: boolean;
  /** Use a remote Runtime worker origin instead of the local provider. */
  experimentalManagedRuntimeUrl?: string;
  /** Bearer credential used only for the remote Runtime worker. */
  experimentalManagedRuntimeToken?: string;
  /** Java Runtime Broker origin used only by the Hosted Harness profile. */
  managedRuntimeBrokerUrl?: string;
  /** Require HTTPS for a non-loopback Broker origin. Defaults to true. */
  managedRuntimeBrokerRequireTls?: boolean;
  /** Service credential used only for Harness-to-Broker calls. */
  managedRuntimeBrokerToken?: string;
  /** Deployment-generated digest for the Hosted Harness private contract. */
  hostedHarnessCapabilityDigest?: string;
  /**
   * Per-SSE-connection writer stall budget (ms). A stream whose write is
   * stuck waiting for `drain` (the consumer stopped reading) for longer
   * than this budget is force-evicted with a terminal `client_evicted`
   * frame. When unset, a default 60s budget applies — the reaper only
   * fires on backpressure stalls, so healthy idle streams are never
   * evicted and the normal write path pays no per-chunk timestamp cost.
   * Direct embeds may pass `0` to disable the reaper; the CLI flag
   * validates positive integers.
   */
  writerIdleTimeoutMs?: number;
  /** ACP child auto-reap delay. Keepalive windows may extend it. */
  channelIdleTimeoutMs?: number;
  /**
   * Minimum idle time (ms) of a zero-session ACP channel before the periodic
   * idle sweep reclaims it. `0` disables the sweep. Default: 300000 (5 min).
   * An explicit positive `channelIdleTimeoutMs` raises the effective threshold
   * to at least that value; hard/critical tree memory pressure lowers it to 0.
   */
  idleAcpReclaimAfterMs?: number;
  /** Session reaper scan interval in ms. 0 = disabled. Default: 60000. */
  sessionReapIntervalMs?: number;
  /** Session idle timeout in ms. 0 = disabled. Default: 1800000 (30 min). */
  sessionIdleTimeoutMs?: number;
  /**
   * Grace period after a prompt settles or the last registered client detaches
   * before an otherwise-idle session may be auto-closed, in ms. `0` = disabled
   * (immediate close). Clients use this window to reconnect without triggering
   * a session rebuild, unless released early by hard/critical memory pressure
   * (in `observe` mode), `maxSessions` admission eviction, worktree reset,
   * condemned-channel drain, or explicit close/kill/shutdown.
   * Default: `300000` (5 min) for `runQwenServe` (bare Bridge embedders retain `0`).
   */
  sessionPromptSettledCloseGraceMs?: number;
  /**
   * Maximum detached idle sessions retained hot within
   * `sessionPromptSettledCloseGraceMs` per workspace bridge. `0` disables
   * detached retention; `Infinity` allows retention up to `maxSessions - 1`.
   * Default: adaptive `clamp(Math.floor(maxSessions / 4), 4, 16)`.
   */
  maxDetachedRetainedSessions?: number;
  /**
   * Maximum concurrent live sessions hosted by a single ACP child process per
   * workspace before overflowing to a new ACP child shard. `0` disables
   * sharding (legacy single-channel mode). Default: `8` for `runQwenServe`
   * (disabled when `experimentalPairedEngines` is enabled).
   */
  maxSessionsPerChild?: number;
  /**
   * Per-phase ACP startup budget in ms: channel creation and `initialize`
   * each receive it, with their pair capped at twice it. Failed startup can
   * additionally await one such teardown budget. Other ACP requests use this
   * timeout too. Must be a positive integer. Default: 10000 (10 s).
   */
  initializeTimeoutMs?: number;
  /**
   * Deadline in ms for engine selection, channel readiness, remembered-language
   * delivery, and ACP load/resume, which uses the remaining time. Defaults to
   * 60000 (60 s), raised to a larger explicitly set initialize timeout. An
   * explicit value here wins outright, including below the default. At an
   * initialize budget >=30000, allow more than twice it plus time for the other
   * preparation stages and the restore request.
   */
  sessionRestoreTimeoutMs?: number;
  /**
   * Wall-clock timeout in ms for a human permission or `ask_user_question`
   * response in daemon mode. 0 = disabled. Default: 0 (wait until an explicit
   * decision or session lifecycle cancellation).
   */
  permissionResponseTimeoutMs?: number;
  /**
   * Enable per-tier HTTP rate limiting. Off by default. When enabled,
   * requests exceeding per-tier limits receive 429 + Retry-After.
   */
  rateLimit?: boolean;
  /** Max prompt requests per window per key (default 10). Requires --rate-limit. */
  rateLimitPrompt?: number;
  /** Max mutation requests per window per key (default 30). Requires --rate-limit. */
  rateLimitMutation?: number;
  /** Max read requests per window per key (default 120). Requires --rate-limit. */
  rateLimitRead?: number;
  /** Rate limit window duration in ms (default 60000). Requires --rate-limit. */
  rateLimitWindowMs?: number;
  /**
   * Accept client-hosted MCP servers over the daemon WS (issue #5626,
   * Phase 2 "reverse tool channel"). When enabled, a connected WS client may
   * send `mcp_register` / `mcp_message` / `mcp_unregister` frames so the
   * daemon's agent can call tools that execute in the client (e.g. the Chrome
   * extension's browser tools). `runQwenServe` only enables this when a caller
   * or environment variable opts in.
   */
  clientMcpOverWs?: boolean;
  /**
   * Tunnel raw CDP to a real browser tab over the reverse `/acp` WS
   * (Plan C "CDP tunnel", issue #5626). When enabled, a loopback CDP client can
   * connect to a new `/cdp` WebSocket and drive ONE real tab via the extension's
   * `chrome.debugger`, reusing browser automation tools. `runQwenServe` enables this for
   * Chrome extension origins or explicit env opt-in; callers may pass `false`.
   */
  cdpTunnelOverWs?: boolean;
  /** Forward the experimental LSP opt-in to spawned ACP children. */
  experimentalLsp?: boolean;
  /**
   * When true, load/resume re-hangs a trailing unanswered ask_user_question.
   * Default false. Forwarded to spawned ACP children.
   */
  restoreAskUserQuestion?: boolean;
  /**
   * Experimental: channels to host in a daemon-managed worker process.
   * Omitted means plain daemon mode with no channel worker.
   */
  channelSelection?: ServeChannelSelection;
  /**
   * Single-slot tenantless standby mode: pre-warm one unbound ACP child
   * immediately without eager primary preheat, emit object-format feature
   * flags on `GET /capabilities`, and accept one-way workspace binding via
   * `POST /qwen/control/standby/bind`.
   */
  standbyOnly?: boolean;
  /** Number of pre-warmed standby ACP children to maintain (positive integer). */
  standbyPoolSize?: number;
  /** Standby replenishment policy after a child is claimed. */
  standbyReplenish?: StandbyReplenishMode;
}

/**
 * Capability envelope returned from `GET /capabilities`. Clients gate UI off
 * `features`, never off `mode` (per protocol-compatibility design).
 *
 * `v` is the wire schema version; bumped only on breaking frame changes.
 */
export interface HostedHarnessCapabilities {
  readonly instanceId?: string;
  readonly features?: readonly string[];
  readonly lifecycleProtocolVersion?: 1;
  readonly lifecycleV2Profiles?: readonly string[];
  readonly titleProtocolVersion?: 1;
  readonly protocolVersions: {
    readonly current: 1;
    readonly supported: readonly [1];
  };
  readonly bootId: string;
  readonly capabilityDigest: string;
}

export interface CapabilitiesEnvelope {
  v: 1;
  managedSubSessionBinding?: string;
  firstTaskAvailable?: true;
  /** Private process generation and protocol for the Hosted Harness client. */
  hostedHarness?: HostedHarnessCapabilities;
  /**
   * Serve protocol versions supported by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   */
  protocolVersions?: ServeProtocolVersions;
  /**
   * Qwen Code CLI/SDK version served by this daemon. Optional because this is
   * additive to v=1; older v=1 daemons omit it.
   */
  qwenCodeVersion?: string;
  /**
   * Shell chosen by the daemon host for direct shell-command execution.
   * Optional additive field: older daemons omit it and clients must not
   * assume a shell quoting contract when it is absent.
   */
  shell?: 'bash' | 'powershell' | 'cmd';
  /** Process-wide live-state polling interval in milliseconds; older daemons omit it. */
  sessionLiveStatePollIntervalMs?: number;
  /** Single-session DELETE accepts `requireIdle=true` and refuses busy sessions. */
  sessionCloseRequireIdle?: true;
  mode: ServeMode;
  features: string[];
  /**
   * Configured model services advertised over HTTP. **Stage 1 always
   * returns `[]`** — the agent uses its single default service and
   * doesn't enumerate it over the wire. Stage 2 will populate this
   * from the registered model adapters so SDK clients can build
   * service-pickers. Until then, SDK consumers should NOT rely on
   * this field being non-empty.
   */
  modelServices: string[];
  /**
   * Absolute primary workspace path. Clients use this to:
   *   - Preserve single-workspace compatibility.
   *   - Omit `cwd` on `POST /session` — the route falls back to this
   *     path when the body has no `cwd` field.
   *
   * Newer daemons list every registered runtime in `workspaces[]`, including
   * the primary runtime when `multi_workspace_sessions` is absent.
   * `workspaceCwd` remains the primary entry for old clients.
   *
   * Optional at the type level (matches the SDK's `DaemonCapabilities`
   * type) because the field is an additive extension of the v=1
   * envelope. Older daemons may omit this field; additive optionality
   * is the correct shape per the protocol's versioning stance. The
   * current server code always populates it.
   */
  workspaceCwd?: string;
  /** Registered workspace runtimes. Older single-workspace daemons may omit it. */
  workspaces?: Array<{
    id: string;
    cwd: string;
    displayName?: string;
    ssh?: { host: string; port?: number; directory: string };
    primary: boolean;
    trusted: boolean;
    /** New whenever the workspace is registered again; routing only. */
    workspaceGeneration?: string;
    scopedFiles?: boolean;
    crossWorkspaceSessionReferences?: boolean;
    /** Whether persistent Agent collaboration is enabled for this workspace. */
    agentCollaborationEnabled?: boolean;
    codexDiagnostics?: boolean;
    localCodex?: boolean;
    workflowsEnabled?: boolean;
    generatedUiAvailable?: boolean;
    removable?: boolean;
    startup?: boolean;
    kind?: 'live';
  }>;
  /**
   * Transport families this daemon supports. Always includes `'rest'`;
   * future builds may add `'acp-http'` and/or `'acp-ws'`. SDK clients
   * use `negotiateTransport()` to auto-select the best available.
   * Additive — older daemons omit this field; SDK consumers should
   * treat absence as `['rest']`.
   */
  transports?: string[];
  /**
   * Daemon-policy namespace. Active values for
   * cross-cutting daemon coordination policies that don't fit on a
   * per-feature flag. Today only `permission` is populated (active
   * `PermissionMediator` strategy); future entries (e.g. `network`,
   * `audit`) extend the namespace without polluting the top-level
   * envelope. Optional / additive — daemons predating F3 omit it.
   */
  policy?: {
    /**
     * Active permission mediation policy. Distinct from the
     * `permission_mediation` capability `modes` list, which
     * advertises the build-supported set; this field tells clients
     * which one is currently in effect.
     */
    permission?: PermissionPolicy;
  };
  /**
   * Active daemon resource limits. Additive to v=1; older daemons may omit it.
   * `null` means the operator explicitly disabled that cap.
   */
  limits?: {
    maxRegisteredWorkspaces?: number;
    maxChannelControlWorkspaces?: number;
    maxPendingPromptsPerSession?: number | null;
    maxSessionsPerWorkspace?: number | null;
    maxTotalSessions?: number | null;
    sessionRestoreTimeoutMs?: number;
    /** Present when `workspace_session_live_state_batch` is advertised. */
    maxSessionLiveStateBatchWorkspaces?: number;
    /** Present when `workspace_file_upload` is advertised. */
    maxWorkspaceFileUploadBytes?: number;
    /** Only raw Skill archives and zip-file sources; legacy limits are unchanged. */
    maxSkillArchiveBytes?: number;
    maxSkillArchiveExpandedBytes?: number;
    maxSkillArchiveEntries?: number;
    maxSkillArchiveManifestBytes?: number;
  };
  /**
   * Language codes accepted by `POST /session/:id/language`.
   * Additive — older daemons omit this field; clients should
   * treat absence as "unknown" rather than "none".
   */
  supportedLanguages?: string[];
}

export interface ServeAuthProviderModel {
  id: string;
  contextWindowSize?: number;
  enableThinking?: boolean;
  modalities?: InputModalities;
  description?: string;
}

export interface ServeAuthProviderBaseUrlOption {
  id: string;
  label: string;
  url: string;
  documentationUrl?: string;
  apiKeyUrl?: string;
}

export interface ServeAuthProviderDescriptor {
  id: string;
  label: string;
  description: string;
  uiGroup?: string;
  protocol: AuthType;
  protocolOptions?: AuthType[];
  baseUrl?: string | ServeAuthProviderBaseUrlOption[];
  envKey?: string;
  models?: ServeAuthProviderModel[];
  modelsEditable?: boolean;
  apiKeyPlaceholder?: string;
  documentationUrl?: string;
  showAdvancedConfig?: boolean;
  uiLabels?: {
    flowTitle?: string;
    baseUrlStepTitle?: string;
  };
  steps: Array<
    'protocol' | 'wireApi' | 'baseUrl' | 'apiKey' | 'models' | 'advancedConfig'
  >;
}

export interface ServeAuthProviderCatalog {
  v: 1;
  workspaceCwd: string;
  providers: ServeAuthProviderDescriptor[];
  groups: Array<{
    id: 'qwencloud' | 'alibaba' | 'third-party' | 'custom';
    label: string;
    description: string;
    providerIds: string[];
  }>;
}

export interface ServeAuthProviderInstallRequest {
  providerId: string;
  protocol?: AuthType;
  wireApi?: ModelWireApi;
  baseUrl?: string;
  apiKey: string;
  modelIds?: string[];
  advancedConfig?: {
    /** Replace all advanced form controls; omitted fields otherwise stay unchanged. */
    replaceExisting?: boolean;
    purpose?: 'image' | 'voice' | 'video' | 'auxiliary';
    videoProtocol?: 'dashscope-video' | 'openai-videos';
    enableThinking?: boolean;
    multimodal?: InputModalities;
    contextWindowSize?: number;
    maxTokens?: number;
  };
}

export interface ServeAuthProviderInstallResult {
  v: 1;
  providerId: string;
  providerLabel: string;
  authType: AuthType;
  modelId?: string;
  baseUrl?: string;
  message: string;
  runtimeSync?: ServeModelProviderRuntimeSyncResult;
}

export interface ServeModelProviderRuntimeSyncResult {
  status: 'applied' | 'deferred' | 'failed';
  modelCatalogWarning?: string;
}

export const CAPABILITIES_SCHEMA_VERSION = 1 as const;

/** @deprecated Use SERVE_FEATURES from the capability registry. */
export const STAGE1_FEATURES = SERVE_FEATURES;

/** @deprecated Use ServeFeature from the capability registry. */
export type Stage1Feature = ServeFeature;
