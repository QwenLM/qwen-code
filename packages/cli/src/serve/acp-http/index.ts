/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import type { IncomingMessage } from 'node:http';
import { TLSSocket } from 'node:tls';
import type { Duplex } from 'node:stream';
import type { Application, Request, Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG } from '@qwen-code/qwen-code-core/config/mcp-server-config.js';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { normalizeSessionIdForLookup } from '@qwen-code/serve/support/config/session-id.js';
import { writeStderrLine } from '@qwen-code/serve/support/utils/stdioHelpers.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import {
  singleTokenCredentials,
  type DesktopRelayCredentialClaim,
  type ListenerScopedCredentials,
} from '../local-control/credentials.js';
import {
  listenerIdentityOf,
  listenerIdentityOfSocket,
} from '../local-control/listener-identity.js';
import type { SseAdmissionCaps } from '../daemon-status.js';
import {
  checkSseAdmission,
  countSseStream,
  evaluateSseAdmission,
} from '../sse-occupancy.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';
import { resolveAcpHttpEnabled } from '../acp-http-enabled.js';
import type { DeviceFlowRegistry } from '../auth/device-flow.js';
import type { AuthenticatedBrowserSession } from '../remote-oauth/types.js';
import {
  originIsExplicitlyAllowed,
  type ParsedAllowOriginPatterns,
} from '../auth.js';
import {
  canonicalHost,
  formatHostForAuthority,
  isLoopbackBind,
} from '../loopback-binds.js';
import {
  AcpDispatcher,
  type LegacyStandaloneSessionRestorer,
  type LiveSessionIsolation,
} from './dispatch.js';
import { WorkspaceRememberTaskLane } from '../workspace-remember.js';
import type {
  WorkspaceRegistry,
  WorkspaceRuntime,
} from '../workspace-registry.js';
import { isInternalWorkspaceRuntime } from '../workspace-runtime-visibility.js';
import {
  isPortableAbsolutePath,
  resolveManagedWorkspaceRuntimeByPathSelector,
  resolveWorkspaceEntryFromParam,
  sendWorkspaceRuntimeUnavailable,
} from '../workspace-route-runtime.js';
import {
  ConnectionRegistry,
  type AcpConnection,
  type AcpConnectionDiagnostic,
} from './connection-registry.js';
import {
  ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
  ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  AcpPreAttachBudget,
  type AcpPreAttachBudgetSnapshot,
} from './pre-attach-budget.js';
import { SseStream } from './sse-stream.js';
import { WsStream } from './ws-stream.js';
import type { RateLimitTier } from '../rate-limit.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import {
  RPC,
  error as rpcError,
  isNotification,
  isRequest,
  isResponse,
  logSafe,
  parseInbound,
  type JsonRpcInbound,
} from './json-rpc.js';
import {
  parseEventEpochHeader,
  parseLastEventId,
} from '../sse-last-event-id.js';
import {
  ClientMcpWsConnection,
  type ClientMcpServerProvider,
} from './client-mcp-ws.js';
import { createClientMcpServerProvider } from './client-mcp-sender-registry.js';
import type {
  CdpTunnelRegistry,
  CdpBridgeEndpoint,
} from '../cdp-tunnel/cdp-tunnel-registry.js';
import {
  isCdpInboundFrameType,
  type CdpOutboundFrame,
} from '../cdp-tunnel/cdp-reverse-link.js';
import { attachCdpClient } from '../cdp-tunnel/cdp-ws.js';
import {
  QWEN_CDP_MCP_COMMAND_ENV,
  resolveCdpMcpCommand,
} from '../cdp-mcp-command.js';
import { safeWsSend } from './safe-ws-send.js';

export const ACP_CONNECTION_HEADER = 'acp-connection-id';
export const ACP_SESSION_HEADER = 'acp-session-id';

/** Pathname of the Plan C CDP-tunnel endpoint (issue #5626). */
const CDP_PATH = '/cdp';

function isActiveDrainCorrelation(
  registry: ConnectionRegistry,
  conn: AcpConnection,
  message: JsonRpcInbound,
): boolean {
  if (isResponse(message) && typeof message.id === 'string') {
    const pending = registry.findPendingClientRequest(message.id);
    return (
      pending !== undefined &&
      (pending.conn === conn || conn.ownsSession(pending.req.sessionId))
    );
  }
  if (
    !(isRequest(message) || isNotification(message)) ||
    message.method !== 'session/cancel'
  ) {
    return false;
  }
  const params =
    message.params !== null && typeof message.params === 'object'
      ? (message.params as { sessionId?: unknown })
      : undefined;
  return (
    typeof params?.sessionId === 'string' &&
    conn.ownsSession(normalizeSessionIdForLookup(params.sessionId))
  );
}

/** Prefix of workspace-qualified WebSocket routes. */
const PLURAL_WS_PREFIX = '/workspaces/';
const PLURAL_ACP_WS_SUFFIX = '/acp';
const PLURAL_VOICE_WS_SUFFIX = '/voice/stream';

/**
 * Extract the raw (undecoded, un-normalized) pathname from a request-target.
 * Unlike `new URL(target).pathname`, this does NOT collapse `.`/`..` segments
 * or resolve percent-encoding, so a traversal like `/workspaces/%2e%2e/acp`
 * cannot be normalized into `/acp` and silently bound to the primary mount.
 */
function rawRequestPathname(reqUrl: string | undefined): string {
  const target = reqUrl ?? '/';
  const qIdx = target.indexOf('?');
  const hIdx = target.indexOf('#');
  let end = target.length;
  if (qIdx >= 0) end = Math.min(end, qIdx);
  if (hIdx >= 0) end = Math.min(end, hIdx);
  return target.slice(0, end);
}

/**
 * Match `/workspaces/<selector><suffix>` (with an optional single trailing
 * slash) against a RAW request-target pathname and return the still-encoded
 * selector, or null when the shape does not match. Rejects empty selectors,
 * extra path segments (slash/backslash), and dot-segment traversal shapes --
 * including percent-encoded variants -- so decoding afterwards can never
 * reintroduce a `/` or `..` that bypassed classification.
 */
function pluralWorkspaceRawSelector(
  rawPath: string,
  suffix: string,
): string | null {
  let p = rawPath;
  if (p.endsWith(`${suffix}/`)) {
    p = p.slice(0, -1);
  }
  if (
    !p.startsWith(PLURAL_WS_PREFIX) ||
    !p.endsWith(suffix) ||
    p.length <= PLURAL_WS_PREFIX.length + suffix.length
  ) {
    return null;
  }
  const selector = p.slice(PLURAL_WS_PREFIX.length, p.length - suffix.length);
  if (
    selector.length === 0 ||
    selector.includes('/') ||
    selector.includes('\\')
  ) {
    return null;
  }
  const lower = selector.toLowerCase();
  if (
    lower === '.' ||
    lower === '..' ||
    lower === '%2e' ||
    lower === '%2e%2e' ||
    lower === '.%2e' ||
    lower === '%2e.'
  ) {
    return null;
  }
  return selector;
}

/**
 * `clientInfo.name` an extension must send on `/acp` to claim the CDP bridge.
 * Cross-package protocol constant — kept in sync with `CDP_BRIDGE_CLIENT_NAME`
 * in `packages/chrome-extension/src/background/service-worker.ts` (the two
 * packages can't share a module).
 */
const CDP_BRIDGE_CLIENT_NAME = 'qwen-cdp-bridge';
const CHROME_DEVTOOLS_MCP_SERVER_NAME = 'chrome-devtools';
const DESKTOP_RELAY_CLIENT_NAME = 'qwen-desktop-relay';
const DESKTOP_RELAY_SERVER_NAME = 'desktop-node-repl';
const RUNTIME_MCP_RETRY_DELAY_MS = 250;
const RUNTIME_MCP_RETRY_ATTEMPTS = 20;

function formatCdpEndpointHost(hostname: string | undefined): string {
  const host = hostname?.trim() || '127.0.0.1';
  if (host === '0.0.0.0' || host === '::' || host === '[::]') {
    return '127.0.0.1';
  }
  const unbracketed =
    host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return unbracketed.includes(':') ? `[${unbracketed}]` : unbracketed;
}

function isAcpChannelUnavailable(err: unknown): boolean {
  return (
    (err as { data?: { errorKind?: unknown } } | undefined)?.data?.errorKind ===
    'acp_channel_unavailable'
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildChromeDevToolsMcpRuntimeConfig(
  localPort: number | undefined,
  hostname: string | undefined,
  env: Readonly<NodeJS.ProcessEnv>,
): Record<string, unknown> | undefined {
  if (
    localPort === undefined ||
    !Number.isInteger(localPort) ||
    localPort <= 0
  ) {
    return undefined;
  }
  const command = resolveCdpMcpCommand(env);
  if (!command) {
    writeStderrLine(
      `qwen serve: set ${QWEN_CDP_MCP_COMMAND_ENV} to enable browser automation MCP (no adapter is bundled)`,
    );
    return undefined;
  }
  return {
    command,
    args: [
      '--wsEndpoint',
      `ws://${formatCdpEndpointHost(hostname)}:${localPort}/cdp`,
    ],
    alwaysLoadTools: true,
    [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]: true,
  };
}

/**
 * Browsers cannot set an `Authorization` header on a WebSocket, so the Web
 * Shell authenticates the `/voice/stream` (and `/acp`) upgrade by offering the
 * bearer token as a `Sec-WebSocket-Protocol` subprotocol of the form
 * `qwen-bearer.<base64url(token)>`. Kept in sync with the encoder in
 * `packages/web-shell/client/voice/useVoiceCapture.ts`.
 */
export const WS_BEARER_SUBPROTOCOL_PREFIX = 'qwen-bearer.';

/**
 * Pull the bearer credential off a WS upgrade request. Prefer the standard
 * `Authorization: Bearer <token>` header (non-browser clients); fall back to
 * the `qwen-bearer.*` subprotocol (browser clients). Returns `undefined` when
 * neither is present or parseable.
 */
function extractUpgradeBearer(req: IncomingMessage): string | undefined {
  const authHeader = req.headers['authorization'];
  if (authHeader && authHeader.includes(' ')) {
    const scheme = authHeader.slice(0, authHeader.indexOf(' ')).toLowerCase();
    if (scheme === 'bearer') {
      const credentials = authHeader.slice(authHeader.indexOf(' ') + 1).trim();
      if (credentials) return credentials;
    }
  }
  const offered = req.headers['sec-websocket-protocol'];
  if (offered) {
    for (const raw of offered.split(',')) {
      const entry = raw.trim();
      if (!entry.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX)) continue;
      const encoded = entry.slice(WS_BEARER_SUBPROTOCOL_PREFIX.length);
      // `Buffer.from(_, 'base64url')` never throws — malformed input just
      // decodes to garbage bytes, which fail the constant-time hash compare
      // at the call site. An empty decode means "no credential offered".
      const decoded = Buffer.from(encoded, 'base64url').toString('utf8');
      if (decoded) return decoded;
    }
  }
  return undefined;
}

/**
 * Grace window after the connection-scoped SSE stream closes before the
 * connection is reaped (if not reconnected and no session stream is live).
 * Long enough to ride out a transient blip / reconnect, short enough to free
 * `ownedSessions` + a `maxConnections` slot well before the 30-min idle TTL.
 */
const CONN_GRACE_MS = 10_000;

/**
 * Grace window after a SESSION-scoped SSE stream closes at the transport level
 * (proxy idle-close, network blip) without an explicit `session/close`. The
 * binding — ownership, in-flight prompt, bridge-client — is kept alive so a
 * reconnect within the window resumes via ring replay (§1.8) instead of being
 * rejected (403) and re-spawning. Short enough to bound the runaway-prompt
 * cost if the client never returns. Mirrors `CONN_GRACE_MS`.
 */
const SESSION_GRACE_MS = 10_000;

const WS_EXEMPT_METHODS = new Set([
  '_qwen/session/heartbeat',
  '_qwen/session/update_metadata',
]);

const WS_READ_METHODS = new Set([
  'session/list',
  '_qwen/session/context',
  '_qwen/session/supported_commands',
  '_qwen/session/context_usage',
  '_qwen/session/tasks',
  '_qwen/session/agents',
  '_qwen/session/agent_trace',
  '_qwen/session/attachments',
  '_qwen/session/lsp',
  '_qwen/session/saved_workflow',
  '_qwen/session/artifacts',
  '_qwen/workspace/mcp',
  '_qwen/workspace/skills',
  '_qwen/workspace/providers',
  '_qwen/workspace/env',
  '_qwen/workspace/preflight',
  '_qwen/workspace/session_groups/list',
  '_qwen/workspace/trust',
  '_qwen/workspace/permissions',
  '_qwen/workspace/voice',
  '_qwen/workspace/tools',
  '_qwen/workspace/mcp/tools',
  '_qwen/workspace/mcp/resources',
  '_qwen/workspace/agents/list',
  '_qwen/workspace/agents/get',
  '_qwen/workspace/memory',
  '_qwen/workspace/memory/remember/get',
  '_qwen/workspace/memory/forget/get',
  '_qwen/workspace/memory/dream/get',
  '_qwen/workspace/auth/status',
  '_qwen/workspace/auth/device_flow/get',
  '_qwen/file/read',
  '_qwen/file/read_bytes',
  '_qwen/file/stat',
  '_qwen/file/list',
  '_qwen/file/glob',
]);

function isSameLoopbackOrigin(
  origin: string,
  localPort?: number,
  hostname?: string,
): boolean {
  if (!localPort) return false;
  const parsed = new URL(origin);
  // Both schemes: under `--tls-cert/--tls-key` the loopback ACP client
  // speaks https, so its Origin header carries `https://`.
  const allowed = new Set([
    `http://localhost:${localPort}`,
    `http://127.0.0.1:${localPort}`,
    `http://[::1]:${localPort}`,
    `https://localhost:${localPort}`,
    `https://127.0.0.1:${localPort}`,
    `https://[::1]:${localPort}`,
  ]);
  const boundHost =
    hostname && isLoopbackBind(hostname)
      ? formatHostForAuthority(hostname)
      : undefined;
  if (boundHost) {
    allowed.add(`http://${boundHost}:${localPort}`);
    allowed.add(`https://${boundHost}:${localPort}`);
  }
  // RFC 7230 §5.4: browsers omit the port in the Origin header when it
  // matches the scheme default (http→80, https→443).
  if (localPort === 80) {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      allowed.add(`http://${host}`);
    }
    if (boundHost) {
      allowed.add(`http://${boundHost}`);
    }
  } else if (localPort === 443) {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      allowed.add(`https://${host}`);
    }
    if (boundHost) {
      allowed.add(`https://${boundHost}`);
    }
  }
  return allowed.has(parsed.origin.toLowerCase());
}

/**
 * Cap on concurrent fire-and-forget client-MCP register/unregister dispatches
 * per WS connection. `mcp_register`/`mcp_unregister` are dispatched off the
 * serialized message queue (not awaited), so without a guard a burst of frames
 * would each independently trigger a provider round-trip — DoS amplification.
 */
const MAX_INFLIGHT_MCP_DISPATCH = 8;

/**
 * A permanently-rejecting client — most often the Chrome extension retrying an
 * origin the daemon was never told to allow — reconnects forever, so one log
 * line per rejection buries the journal (#13966). Each distinct rejection
 * category, listener and client address is logged once, then suppressed until
 * this window elapses; the line that does get written carries the full reason.
 */
const UPGRADE_REJECT_LOG_INTERVAL_MS = 60_000;

/** Upper bound on the rejection-log dedupe map, evicting least recent first. */
const MAX_UPGRADE_REJECT_LOG_KEYS = 256;

// How many distinct reasons one key remembers. The count that reaches the next
// log line only needs a few; keeping every distinct value would let a client
// vary a header and grow the payload without bound while `MAX_UPGRADE_REJECT_LOG_KEYS`
// caps only the number of keys.
const MAX_UPGRADE_REJECT_REASONS = 16;

export interface MountAcpHttpOptions {
  boundWorkspace: string;
  /** Process-level fallback for embedded mounts and parent-process runtimes. */
  daemonEnv?: Readonly<NodeJS.ProcessEnv>;
  workspace: DaemonWorkspaceService;
  fsFactory?: WorkspaceFileSystemFactory;
  deviceFlowRegistry?: DeviceFlowRegistry;
  enabled?: boolean;
  path?: string;
  maxConnections?: number;
  /**
   * Daemon-wide stream admission caps (issue #17554), shared with the REST
   * surfaces. Absent means unlimited (direct embeds / unit fixtures). The
   * per-mount ACP connection cap remains as the protocol-level bound.
   */
  sseAdmissionCaps?: SseAdmissionCaps;
  /** Bearer token for WS auth (WS bypasses Express middleware). */
  token?: string;
  /**
   * Listener-scoped credentials. Supersedes `token` when set: the LAN listener
   * attached by Local Control accepts a different credential than the primary
   * one, which a single token cannot express. Falls back to `token` so callers
   * that predate Local Control keep working unchanged.
   */
  credentials?: ListenerScopedCredentials;
  /**
   * Parsed `--allow-origin` allowlist. The WS CSRF check (CSWSH defence)
   * rejects non-loopback origins; origins in this allowlist are also accepted,
   * so a browser extension (`chrome-extension://<id>`) can open the reverse
   * tool channel. Mirrors the REST CORS allowlist (`allowOriginCors`).
   */
  allowedOrigins?:
    | ParsedAllowOriginPatterns
    | {
        allowsExplicit(origin: string, opts?: { webSocket?: boolean }): boolean;
      };
  /** Hostname the daemon is listening on; used by local MCP child processes. */
  hostname?: string;
  /** Effective direct session shell policy for ACP initialize/dispatch. */
  sessionShellCommandEnabled?: boolean;
  archiveCoordinator?: SessionArchiveCoordinator;
  /**
   * The daemon-wide session-id admission shared with every other transport.
   * Required: a mount-local fallback could not see draining generations, so
   * the host must inject the shared instance (as `createServeApp` does).
   */
  requestedSessionIdAdmission: RequestedSessionIdAdmission;
  /** Shared lane for sessionless workspace remember tasks. */
  workspaceRememberLane: WorkspaceRememberTaskLane;
  /** Rate limit checker for WS messages (WS bypasses Express middleware). */
  checkRate?: (key: string, tier: RateLimitTier) => boolean;
  /**
   * Opt-in: accept client-hosted MCP servers over the WS (issue #5626,
   * Phase 2 "reverse tool channel"). When true, inbound `mcp_register` /
   * `mcp_message` / `mcp_unregister` frames are handled per-connection. Off by
   * default — the public contract is still settling.
   */
  clientMcpOverWs?: boolean;
  /**
   * Injection point for the deep wiring into the agent's live MCP stack. When
   * supplied, an `mcp_register` frame registers a real SDK-type runtime MCP
   * server whose discovery + tool calls round-trip over the WS. When omitted,
   * `mcp_register` is rejected with a structured `not_wired` error (the WS
   * framing + correlation still work, but no agent-visible server is created).
   *
   * Single shared instance — used by the round-trip test, which injects one
   * provider for the whole server. Production wires the per-connection
   * {@link clientMcpProviderFactory} instead (so each WS connection gets its
   * own runtime-MCP originator id). When both are set the factory wins.
   */
  clientMcpProvider?: ClientMcpServerProvider;
  /**
   * Per-WS-connection provider factory (issue #5626, production wiring). Called
   * once per connection (lazily, on the first client-MCP frame) with the
   * connection's stable id, so runtime-MCP mutations the provider performs are
   * attributed to that connection. Takes precedence over
   * {@link clientMcpProvider}.
   */
  clientMcpProviderFactory?: (connectionId: string) => ClientMcpServerProvider;
  /**
   * Opt-in: tunnel raw CDP to a real browser tab over the reverse `/acp` WS
   * (Plan C, issue #5626). When true, a `/cdp` upgrade branch accepts a loopback
   * puppeteer client and inbound `cdp_*` frames are routed to the bound reverse
   * link. Off by default.
   */
  cdpTunnelOverWs?: boolean;
  /**
   * Process-scoped registry that pairs the extension `/acp` reverse connection
   * with the `/cdp` endpoint. Required when {@link cdpTunnelOverWs} is on;
   * ignored otherwise.
   */
  cdpTunnelRegistry?: CdpTunnelRegistry;
  /**
   * Phase 4 (issue #6378): the daemon's workspace registry. When present and it
   * has non-primary runtimes, `/workspaces/:workspace/acp` mounts a per-runtime
   * ACP dispatcher for each registered workspace. Legacy `/acp` stays bound to
   * the primary runtime.
   */
  workspaceRegistry?: WorkspaceRegistry;
  /** Live primary trust decision for legacy `/acp` operations. */
  isPrimaryWorkspaceTrusted?: () => boolean;
  /**
   * Additional non-ACP WebSocket routes (e.g. `/voice/stream`) that reuse this
   * upgrade listener's security checks. Matched paths skip the ACP init flow.
   */
  extraWsRoutes?: readonly ExtraWsRoute[];
  /** Java's one-time terminal ticket replaces daemon bearer verification. */
  managedTerminalUpgrade?: {
    matches: (rawPath: string) => boolean;
    forward: (
      req: IncomingMessage,
      socket: Duplex,
      head: Buffer,
      tracked: Set<Duplex>,
    ) => void;
  };
  workspaceVoiceConnection?: (
    runtime: WorkspaceRuntime,
    ws: WebSocket,
    req: IncomingMessage,
  ) => void;
  liveSessionIsolation?: LiveSessionIsolation;
  standaloneSessionService?: LegacyStandaloneSessionRestorer;
  executionSandbox?: ExecutionSandboxSettings;
}

/**
 * A non-ACP WebSocket route that shares the daemon's single upgrade listener
 * (and therefore its loopback / host-allowlist / CSRF / bearer-token checks)
 * instead of attaching a second `'upgrade'` listener — the ACP listener
 * `socket.destroy()`s unknown paths, so a competing listener can't coexist.
 */
export interface ExtraWsRoute {
  path: string;
  /** The route resolves its own workspace lifecycle instead of using primary. */
  bypassPrimaryDrain?: boolean;
  onConnection: (ws: WebSocket, req: IncomingMessage) => void;
}

/**
 * Per-workspace ACP mount. Phase 4 (issue #6378) turns the single-runtime
 * `/acp` into one mount per workspace runtime: each owns its own
 * `ConnectionRegistry` + `AcpDispatcher` (built from that runtime's bridge /
 * workspace / fsFactory / device-flow / remember-lane), while the HTTP handlers
 * and the single WS upgrade listener select the mount by URL path. CDP-bridge
 * runtime-MCP wiring stays primary-only, so non-primary mounts get no-op CDP
 * hooks.
 */
interface RuntimeAcpMount {
  /** Whether this mount is the daemon's primary runtime. CDP-tunnel claims and
   *  chrome-devtools MCP wiring are primary-only. */
  readonly primary: boolean;
  readonly workspaceCwd: string;
  readonly routeLabel: string;
  readonly rateLimitScope: string;
  readonly registry: ConnectionRegistry;
  readonly dispatcher: AcpDispatcher;
  readonly workspaceRememberLane: WorkspaceRememberTaskLane;
  readonly webSockets: Set<WebSocket>;
  readonly pendingWebSockets: Set<WebSocket>;
  draining: boolean;
  readonly ensureChromeDevToolsMcpRegistered: (
    localPort: number | undefined,
    originatorClientId: string,
  ) => void;
  readonly removeChromeDevToolsMcpIfUnused: (
    originatorClientId: string,
  ) => void;
  readonly clientMcpProviderFactory?: (
    connectionId: string,
  ) => ClientMcpServerProvider;
}

function workspaceRateLimitKey(
  mount: RuntimeAcpMount,
  clientKey: string,
): string {
  return JSON.stringify([clientKey, mount.rateLimitScope]);
}

/** Per-mount ACP connection counts (primary + each trusted secondary). */
export interface AcpHttpMountSnapshot {
  /** Workspace id, or `null` for the primary/legacy `/acp` mount. */
  workspaceId: string | null;
  primary: boolean;
  connectionCount: number;
  wsStreams: number;
  preAttachGuardFailures: number;
  /** Number of live ACP child shards currently serving this workspace mount. */
  activeAcpChildren?: number;
}

export interface AcpHttpConnectionDiagnostic extends AcpConnectionDiagnostic {
  workspaceId: string | null;
  workspaceCwd: string;
  primary: boolean;
}

/** Aggregate ACP HTTP observability across every mounted runtime. */
export interface AcpHttpSnapshot {
  connectionCount: number;
  connectionStreams: number;
  sessionStreams: number;
  sseStreams: number;
  wsStreams: number;
  pendingClientRequests: number;
  bufferedConnectionFrames: number;
  bufferedSessionFrames: number;
  pendingDeliveryFrames: number;
  preAttach: AcpPreAttachBudgetSnapshot;
  mounts: AcpHttpMountSnapshot[];
  connections: AcpHttpConnectionDiagnostic[];
}

export interface AcpHttpHandle {
  dispose(): void;
  registry: ConnectionRegistry;
  /**
   * Aggregate connection snapshot across the primary mount and every trusted
   * secondary runtime — so daemon metrics report all workspaces' ACP
   * connections, not just the primary's.
   */
  getSnapshot(): AcpHttpSnapshot;
  beginWorkspaceDrain(workspaceId: string): void;
  cancelWorkspaceDrain(workspaceId: string): void;
  getWorkspaceActivity(workspaceId: string): {
    acpConnections: number;
    memoryTasks: number;
  };
  /**
   * Return the remember lane for a workspace, creating a secondary mount on
   * demand for trusted non-primary runtimes. Returns undefined once the handle
   * is disposed (callers answer 503) or for an unknown/untrusted runtime.
   */
  ensureWorkspaceRememberLane(
    workspaceId: string,
  ): WorkspaceRememberTaskLane | undefined;
  /** Non-creating lane lookup for read routes; undefined when no mount exists. */
  getWorkspaceRememberLane(
    workspaceId: string,
  ): WorkspaceRememberTaskLane | undefined;
  /** Commit memory teardown while sockets remain open for terminal events. */
  commitWorkspaceRemoval(workspaceId: string): void;
  disposeWorkspace(workspaceId: string): void;
  /** Attach HTTP server post-listen to enable WebSocket upgrade. */
  attachServer(server: import('node:http').Server): void;
  /**
   * Stop serving upgrades on `server` and close the sockets already upgraded
   * off it. Used when Local Control's LAN listener goes away; the primary
   * listener is detached by `dispose()` instead.
   */
  detachServer(server: import('node:http').Server): void;
}

function runtimeEffectiveEnv(
  runtime: WorkspaceRuntime,
  daemonEnv: Readonly<NodeJS.ProcessEnv>,
): Readonly<NodeJS.ProcessEnv> {
  if (runtime.env.mode === 'runtime-overlay') {
    // An empty overlay must stay isolated instead of inheriting daemon values.
    return runtime.env.effectiveEnv ?? {};
  }
  return runtime.env.effectiveEnv ?? daemonEnv;
}

/**
 * Mount the official ACP Streamable HTTP transport (RFD #721) on an
 * existing Express app, backed by the shared `HttpAcpBridge`. Additive:
 * the REST surface (`/session/*`) is untouched (design doc §6).
 *
 * Wire shape (single `/acp` endpoint):
 *   - POST   {initialize}  → 200 + capabilities JSON + `Acp-Connection-Id`
 *   - POST   {other}       → 202; reply delivered on a long-lived SSE stream
 *   - GET    (conn header) → connection-scoped SSE stream
 *   - GET    (conn+session)→ session-scoped SSE stream
 *   - DELETE               → 202; tears the connection down
 */
export function mountAcpHttp(
  app: Application,
  bridge: HttpAcpBridge,
  opts: MountAcpHttpOptions,
): AcpHttpHandle | undefined {
  const enabled = opts.enabled ?? resolveAcpHttpEnabled();
  if (!enabled) return undefined;

  const daemonEnv = opts.daemonEnv ?? process.env;
  const primarySessionRuntimeBaseDir =
    opts.workspaceRegistry?.primary.sessionRuntimeBaseDir ??
    Storage.getRuntimeBaseDir();
  const archiveCoordinator =
    opts.archiveCoordinator ?? new SessionArchiveCoordinator();
  const requestedSessionIdAdmission = opts.requestedSessionIdAdmission;
  const getPrimaryEnv = () =>
    opts.workspaceRegistry
      ? runtimeEffectiveEnv(opts.workspaceRegistry.primary, daemonEnv)
      : daemonEnv;
  const path = opts.path ?? '/acp';
  const preAttachBudget = new AcpPreAttachBudget({
    maxFrames: ACP_PRE_ATTACH_MAX_FRAMES_GLOBAL,
    maxBytes: ACP_PRE_ATTACH_MAX_PAYLOAD_BYTES_GLOBAL,
  });
  const dispatcherRef: { current?: AcpDispatcher } = {};
  // Lifecycle gate: once `dispose()` runs, late/in-flight HTTP requests get a
  // 503 instead of racing torn-down registries (issue #6378 daemon shutdown).
  let disposed = false;
  const rejectIfDisposed = (res: Response): boolean => {
    if (!disposed) return false;
    res.status(503).json({
      error: 'ACP HTTP transport has been disposed',
      code: 'server_disposed',
    });
    return true;
  };
  const rejectIfUnavailable = (
    mount: RuntimeAcpMount,
    res: Response,
  ): boolean => {
    if (rejectIfDisposed(res)) return true;
    if (!mount.draining) return false;
    res.set('Retry-After', '5');
    res.status(503).json({
      error: 'Workspace runtime is being removed',
      code: 'workspace_draining',
      workspaceCwd: mount.workspaceCwd,
    });
    return true;
  };
  // When a session/connection tears down with a permission still pending,
  // cancel it on the bridge so the agent's prompt isn't left blocked.
  const registry = new ConnectionRegistry(
    (req, clientId) => {
      // Defensive, matching the `detachClient` callback below: if a future
      // refactor introduces async work between registry and dispatcher
      // creation, a teardown racing in here must not crash
      // `abandonPendingForSession`. Log and report "not cancelled" instead of
      // throwing through the teardown path.
      if (!dispatcherRef.current) {
        writeStderrLine(
          'qwen serve: /acp abandonPending called before dispatcher initialized (skipped)',
        );
        return false;
      }
      return dispatcherRef.current.cancelAbandonedPermission(req, clientId);
    },
    // Best-effort bridge detach so a torn-down connection's bridge-stamped
    // client ids don't linger in the bridge's voter/known-client sets.
    (sessionId, clientId) => {
      void bridge.detachClient(sessionId, clientId).catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: /acp detachClient(${sessionId}) failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
    },
    opts.maxConnections,
    undefined,
    preAttachBudget,
  );
  let cdpMcpRegistered = false;
  let cdpMcpRegistering: Promise<void> | undefined;
  let cdpMcpTerminalSkipLogged = false;

  async function removeChromeDevToolsMcp(
    originatorClientId: string,
  ): Promise<void> {
    if (!cdpMcpRegistered) return;
    cdpMcpRegistered = false;
    try {
      await bridge.removeRuntimeMcpServer(
        CHROME_DEVTOOLS_MCP_SERVER_NAME,
        originatorClientId,
      );
    } catch (err) {
      writeStderrLine(
        `qwen serve: failed to remove ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  function removeChromeDevToolsMcpIfUnused(originatorClientId: string): void {
    void (async () => {
      if (opts.cdpTunnelRegistry?.hasActive()) return;
      if (cdpMcpRegistering) await cdpMcpRegistering;
      if (opts.cdpTunnelRegistry?.hasActive()) return;
      await removeChromeDevToolsMcp(originatorClientId);
    })().catch((err) => {
      writeStderrLine(
        `qwen serve: failed to clean up ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    });
  }

  function ensureChromeDevToolsMcpRegistered(
    localPort: number | undefined,
    originatorClientId: string,
  ): void {
    if (opts.token) {
      if (!cdpMcpTerminalSkipLogged) {
        writeStderrLine(
          `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped because /cdp requires bearer auth`,
        );
        cdpMcpTerminalSkipLogged = true;
      }
      return;
    }
    if (cdpMcpRegistered || cdpMcpRegistering || cdpMcpTerminalSkipLogged) {
      return;
    }
    const runtimeConfig = buildChromeDevToolsMcpRuntimeConfig(
      localPort,
      opts.hostname,
      daemonEnv,
    );
    if (!runtimeConfig) {
      cdpMcpTerminalSkipLogged = true;
      return;
    }
    cdpMcpRegistering = (async () => {
      try {
        let result: Awaited<ReturnType<typeof bridge.addRuntimeMcpServer>>;
        for (let attempt = 0; ; attempt++) {
          try {
            result = await bridge.addRuntimeMcpServer(
              CHROME_DEVTOOLS_MCP_SERVER_NAME,
              runtimeConfig,
              originatorClientId,
            );
            break;
          } catch (err) {
            if (
              !isAcpChannelUnavailable(err) ||
              attempt >= RUNTIME_MCP_RETRY_ATTEMPTS ||
              !opts.cdpTunnelRegistry?.hasActive()
            ) {
              throw err;
            }
            await delay(RUNTIME_MCP_RETRY_DELAY_MS);
          }
        }
        if ((result as { skipped?: boolean }).skipped) {
          writeStderrLine(
            `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped: ${
              (result as { reason?: string }).reason ?? 'unknown'
            }`,
          );
          return;
        }
        if ((result as { shadowedSettings?: boolean }).shadowedSettings) {
          await bridge
            .removeRuntimeMcpServer(
              CHROME_DEVTOOLS_MCP_SERVER_NAME,
              originatorClientId,
            )
            .catch(() => {});
          cdpMcpTerminalSkipLogged = true;
          writeStderrLine(
            `qwen serve: ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP skipped because settings already define it`,
          );
          return;
        }
        cdpMcpRegistered = true;
        if (!opts.cdpTunnelRegistry?.hasActive()) {
          await removeChromeDevToolsMcp(originatorClientId);
        }
      } catch (err) {
        writeStderrLine(
          `qwen serve: failed to add ${CHROME_DEVTOOLS_MCP_SERVER_NAME} runtime MCP: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } finally {
        cdpMcpRegistering = undefined;
      }
    })();
  }

  const dispatcher = new AcpDispatcher(
    bridge,
    opts.boundWorkspace,
    getPrimaryEnv,
    opts.workspace,
    opts.workspaceRememberLane,
    requestedSessionIdAdmission,
    opts.fsFactory,
    opts.deviceFlowRegistry,
    opts.sessionShellCommandEnabled === true,
    registry,
    archiveCoordinator,
    opts.isPrimaryWorkspaceTrusted ??
      (() => {
        const entry = opts.workspaceRegistry?.primaryEntry;
        return entry
          ? entry.state === 'active' && entry.current?.runtime.trusted === true
          : true;
      }),
    () => {
      const guard = opts.workspaceRegistry?.primaryEntry.current?.guard;
      return guard ? () => guard.assertOpen() : undefined;
    },
    undefined,
    primarySessionRuntimeBaseDir,
    () => {
      const runtime = opts.workspaceRegistry?.primary;
      return runtime
        ? {
            bridge: runtime.bridge,
            sessionRuntimeBaseDir: runtime.sessionRuntimeBaseDir,
            workspaceId: runtime.workspaceId,
          }
        : {
            bridge,
            sessionRuntimeBaseDir: primarySessionRuntimeBaseDir,
          };
    },
    undefined,
    (cwd) => opts.workspaceRegistry?.getByWorkspaceCwd(cwd) !== undefined,
    opts.workspaceRegistry,
    opts.executionSandbox,
  );
  dispatcherRef.current = dispatcher;

  // Phase 4: the primary runtime's mount. Non-primary mounts are added later in
  // this milestone; the HTTP handlers and WS upgrade listener resolve the mount
  // by URL path and delegate to these same helpers.
  const primaryMount: RuntimeAcpMount = {
    primary: true,
    workspaceCwd: opts.boundWorkspace,
    routeLabel: logSafe(path),
    rateLimitScope: opts.workspaceRegistry?.primary.workspaceId ?? 'primary',
    registry,
    dispatcher,
    workspaceRememberLane: opts.workspaceRememberLane,
    webSockets: new Set(),
    pendingWebSockets: new Set(),
    draining: false,
    ensureChromeDevToolsMcpRegistered,
    removeChromeDevToolsMcpIfUnused,
    clientMcpProviderFactory: opts.clientMcpProviderFactory,
  };

  // DELETE /acp handler, parameterized by the resolved mount so the legacy
  // `/acp` and the Phase 4 `/workspaces/:workspace/acp` share one implementation.
  const handleAcpDelete = (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): void => {
    if (rejectIfUnavailable(mount, res)) return;
    const connectionId = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connectionId) {
      res.status(400).json({ error: 'Missing Acp-Connection-Id' });
      return;
    }
    // NOTE: like every other route, DELETE is gated by deployment-level
    // operator authority, not by ownership of this ACP connection. Any
    // authorized caller may therefore tear down any connection (same posture
    // as the REST `DELETE /session/:id`). A per-connection secret would add
    // intra-operator isolation; deferred with the rest of the multi-tenant
    // hardening (design §7).
    const existed = mount.registry.delete(connectionId);
    if (existed) {
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} connection deleted ${connectionId.slice(0, 8)} (remaining=${mount.registry.size})`,
      );
    }
    res.status(202).end();
  };

  // ── POST /acp ──────────────────────────────────────────────────────
  const handleAcpPost = async (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): Promise<void> => {
    if (rejectIfDisposed(res)) return;
    // RFD: Content-Type MUST be application/json; otherwise 415.
    const ct = req.headers['content-type'];
    if (!ct || !ct.startsWith('application/json')) {
      res.status(415).json({ error: 'Content-Type must be application/json' });
      return;
    }
    // RFD: batch JSON-RPC arrays → 501 Not Implemented.
    if (Array.isArray(req.body)) {
      res
        .status(501)
        .json({ error: 'Batch JSON-RPC requests are not supported' });
      return;
    }
    const parsed = parseInbound(req.body);
    if (!parsed.ok) {
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} malformed request from ${req.socket?.remoteAddress}: ${parsed.error.error.message}`,
      );
      res.status(400).json(parsed.error);
      return;
    }
    const message = parsed.message;
    const cleanupMessage =
      (isRequest(message) || isNotification(message)) &&
      message.method === 'session/cancel';
    if (mount.draining && !isResponse(message) && !cleanupMessage) {
      res.set('Retry-After', '5');
      res.status(503).json({
        error: 'Workspace runtime is being removed',
        code: 'workspace_draining',
        workspaceCwd: mount.workspaceCwd,
      });
      return;
    }

    // `initialize` mints a connection and replies inline (200 + JSON).
    if (isRequest(message) && message.method === 'initialize') {
      const conn = mount.registry.create(isLoopbackReq(req));
      if (conn)
        conn.preserveRunningPromptsOnDisconnect =
          listenerIdentityOf(req).kind === 'remote-access';
      if (!conn) {
        // Connection cap reached — shed load rather than grow unbounded.
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} connection cap reached (max=${mount.registry.connectionCap}), rejecting initialize`,
        );
        res.setHeader('Retry-After', '5');
        res
          .status(503)
          .json(
            rpcError(
              message.id,
              RPC.INTERNAL_ERROR,
              'Too many ACP connections; retry later',
            ),
          );
        return;
      }
      const requestedVersion =
        message.params &&
        typeof message.params === 'object' &&
        !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)['protocolVersion']
          : undefined;
      res.setHeader('Acp-Connection-Id', conn.connectionId);
      res.status(200).json({
        // success envelope: clients correlate by the request id.
        jsonrpc: '2.0',
        id: message.id,
        result: mount.dispatcher.buildInitializeResult(
          conn.connectionId,
          requestedVersion,
        ),
      });
      writeStderrLine(
        `qwen serve: ${mount.routeLabel} connection established ${conn.connectionId.slice(0, 8)} ` +
          `(loopback=${conn.fromLoopback}, active=${mount.registry.size})`,
      );
      return;
    }

    const connHeader = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connHeader) {
      res
        .status(400)
        .json(
          rpcError(
            isRequest(message) ? message.id : null,
            RPC.INVALID_REQUEST,
            'Missing Acp-Connection-Id',
          ),
        );
      return;
    }
    const conn = mount.registry.get(connHeader);
    if (!conn) {
      res
        .status(404)
        .json(
          rpcError(
            isRequest(message) ? message.id : null,
            RPC.INVALID_REQUEST,
            'Unknown Acp-Connection-Id',
          ),
        );
      return;
    }
    if (mount.draining) {
      if (!isActiveDrainCorrelation(mount.registry, conn, message)) {
        res.set('Retry-After', '5');
        res.status(503).json({
          error: 'Workspace runtime is being removed',
          code: 'workspace_draining',
          workspaceCwd: mount.workspaceCwd,
        });
        return;
      }
    }

    // Rate limit ACP HTTP POST (mirrors the WS checkRate path).
    if (opts.checkRate && isRequest(message)) {
      const m = message.method;
      if (!WS_EXEMPT_METHODS.has(m)) {
        const tier: RateLimitTier =
          m === 'session/prompt' || m === '_qwen/session/prompt'
            ? 'prompt'
            : WS_READ_METHODS.has(m)
              ? 'read'
              : 'mutation';
        const httpKey = (req.socket?.remoteAddress ?? 'http-unknown').replace(
          /^::ffff:/,
          '',
        );
        if (!opts.checkRate(workspaceRateLimitKey(mount, httpKey), tier)) {
          res.setHeader('Retry-After', '5');
          res.status(429).json({
            error: 'Rate limit exceeded',
            code: 'rate_limit_exceeded',
            tier,
          });
          return;
        }
      }
    }

    // Per RFD: non-initialize POST acks 202; the reply rides an SSE stream.
    res.status(202).end();
    // Response already sent — `handle` delivers everything else over SSE, so
    // swallow+log any late rejection rather than let it escape as an
    // unhandled rejection (which could take the daemon down).
    await mount.dispatcher
      .handle(
        conn,
        message,
        headerOf(req, ACP_SESSION_HEADER),
        isLoopbackReq(req),
      )
      .catch((err: unknown) => {
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} handle error: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  };

  app.post(path, (req: Request, res: Response) =>
    handleAcpPost(primaryMount, req, res),
  );

  // ── GET /acp (SSE) ─────────────────────────────────────────────────
  const handleAcpGet = (
    mount: RuntimeAcpMount,
    req: Request,
    res: Response,
  ): void => {
    if (rejectIfUnavailable(mount, res)) return;
    // RFD: Accept MUST include text/event-stream; otherwise 406.
    const accept = req.headers['accept'] ?? '';
    if (!accept.includes('text/event-stream')) {
      res
        .status(406)
        .json({ error: 'Accept header must include text/event-stream' });
      return;
    }
    const connHeader = headerOf(req, ACP_CONNECTION_HEADER);
    if (!connHeader) {
      res.status(400).json({ error: 'Missing Acp-Connection-Id' });
      return;
    }
    const conn = mount.registry.get(connHeader);
    if (!conn) {
      res.status(404).json({ error: 'Unknown Acp-Connection-Id' });
      return;
    }
    const rawSessionId = headerOf(req, ACP_SESSION_HEADER);
    const sessionId = rawSessionId
      ? normalizeSessionIdForLookup(rawSessionId)
      : undefined;

    // Authorization BEFORE resource admission (review R1-3): a foreign
    // session id must keep its terminal 403 even at saturation — a retryable
    // 503 would send the client into an endless back-off against a request
    // that can never succeed, and log a refusal for a request that would
    // have consumed no slot.
    if (sessionId && !conn.ownsSession(sessionId)) {
      res.status(403).json({ error: 'Session not owned by this connection' });
      return;
    }

    // Shared stream admission (issue #17554): ACP SSE pins a listener slot
    // exactly like the REST event stream, so it counts against the same
    // aggregate cap and per-listener clamps.
    if (
      !checkSseAdmission({
        surface: 'acpSse',
        req,
        res,
        caps: opts.sseAdmissionCaps,
      })
    ) {
      return;
    }

    if (!sessionId) {
      // Connection-scoped stream. onClose logs the disconnect so a
      // half-dead connection (conn stream gone, replies silently buffering)
      // leaves an operator breadcrumb.
      const connId = conn.connectionId;
      const stream = new SseStream(
        res,
        () => {
          writeStderrLine(
            `qwen serve: ${mount.routeLabel} connection stream closed (${connId.slice(0, 8)})`,
          );
          // Grace-period reap: a dead connection otherwise locks its
          // ownedSessions + counts against maxConnections for the full 30-min
          // idle TTL. After the grace window, reap UNLESS a reconnect
          // re-attached the conn stream (clears the timer) OR a session
          // stream is still live (client is active — only the conn stream
          // blipped, don't kill its sessions/prompts) OR a session is itself
          // mid-reconnect within its OWN grace window (`hasRecoverableSession`)
          // — reaping then would 404 the imminent session resume and abort the
          // in-flight prompt before SESSION_GRACE_MS promised.
          conn.clearGraceTimer();
          // Reap iff the grace has elapsed and this dead conn stream is still
          // current with nothing live or mid-reconnect. Shared by the grace
          // timer and the post-session-grace re-check (below) so a connection
          // blocked from reaping by a then-recoverable session doesn't linger
          // until the 30-min idle sweep after that session finally tears down.
          const reapConnIfDead = () => {
            if (
              mount.registry.get(connId) === conn &&
              conn.connStream === stream &&
              conn.connGraceExpired &&
              !conn.hasLiveSessionStream() &&
              !conn.hasRecoverableSession()
            ) {
              writeStderrLine(
                `qwen serve: ${mount.routeLabel} reaping connection ${connId.slice(0, 8)} (conn stream gone, no live session stream)`,
              );
              mount.registry.delete(connId);
            }
          };
          conn.connGraceTimer = setTimeout(() => {
            conn.connGraceExpired = true;
            reapConnIfDead();
          }, CONN_GRACE_MS);
          conn.connGraceTimer.unref?.();
          // When a session's reclaim grace expires it may have been the last
          // thing blocking this reap; re-evaluate then too.
          conn.onSessionGraceExpired = reapConnIfDead;
        },
        () => conn.touch(),
      );
      countSseStream('acpSse', req, res);
      stream.open();
      conn.attachConnStream(stream);
      return;
    }

    // Session-scoped stream — ownership was verified above the admission
    // gate (created via session/new or attached via session/load|resume).
    // Stops one connection eavesdropping on another's session event stream.

    // Fresh controller per stream so a reconnect gets a live (non-aborted)
    // signal; `attachSessionStream` installs it and tears down any prior
    // stream/subscription. onClose aborts THIS stream's controller — a
    // stale stream closing can't cancel a newer subscription.
    const ac = new AbortController();
    const stream = new SseStream(
      res,
      () => {
        // Transport-level close (tab close / network drop / proxy idle-close):
        // stop THIS stream's event pump only. The prompt + ownership are NOT
        // torn down here — `detachSessionStream` (below) keeps them across a
        // grace window so a reconnect can resume (§1.8). Only an expired grace,
        // an explicit `session/close`, or connection teardown aborts the prompt.
        ac.abort();
      },
      () => conn.touch(),
    );
    // Resume cursor: an EventSource/SSE client auto-resends the last `id:` it
    // saw as `Last-Event-ID` on reconnect. Drives the EventBus ring replay so
    // content frames produced during a mid-turn proxy gap are recovered (§1.8).
    const lastEventId = parseLastEventId(
      headerOf(req, 'last-event-id'),
      '/acp ',
    );
    // Epoch token paired with the resume cursor (DAEMON-001). Invalid values
    // degrade to "not provided" so the bus falls back to the numeric
    // stale-cursor heuristic.
    const eventEpoch = parseEventEpochHeader(
      headerOf(req, 'x-qwen-event-epoch'),
      '/acp ',
    );
    // Advertise the current bus epoch BEFORE `stream.open()` flushes headers
    // so every subscription (including the first, cursor-less one) learns the
    // epoch to pair with its resume cursor on later reconnects.
    const busEpoch = mount.dispatcher.getSessionEventEpoch(sessionId);
    if (busEpoch !== undefined) {
      res.setHeader('X-Qwen-Event-Epoch', busEpoch);
    }
    // Open (write SSE headers + `retry:`) BEFORE attaching, so the protocol
    // handshake precedes any buffered frames the attach flushes.
    countSseStream('acpSse', req, res);
    stream.open();
    // Pass the resume cursor INTO attach: when resuming, attach skips flushing
    // id-bearing buffered frames because the ring replay below redelivers every
    // bus event after `lastEventId` exactly once — including any frame lost
    // in-flight to the dead socket (whose id sits below the buffer's ids but
    // above the client's cursor). Advancing the cursor past the buffer instead
    // would silently drop that frame; flushing AND replaying would double-send.
    // Id-less JSON-RPC replies are still flushed (they aren't ring events).
    conn.attachSessionStream(sessionId, stream, ac, lastEventId);
    // When the pump settles, branch on WHY:
    //  • the transport closed the stream (proxy idle-close / tab close) →
    //    DETACH with a grace window: keep ownership + the in-flight prompt so a
    //    reconnect resumes (§1.8); full teardown only if no reconnect arrives.
    //  • the pump ended while the stream is still open (subprocess done /
    //    iterator error) → the stream is a zombie; full close now.
    // Both are identity-guarded so a stale stream can't act on a newer one.
    // INVARIANT (cross-file, mirrors the CONTRACT comment in
    // `connection-registry.ts` `attachSessionStream`): the identity checks below
    // (`conn.sessions.get(sessionId)?.stream === stream`) are load-bearing and
    // depend on `attachSessionStream` installing the NEW stream BEFORE the old
    // one's pump settles here. If a refactor closed the old stream first, this
    // settling pump would see `stream !== current` and fall into the "superseded"
    // no-op while the reclaim is mid-flight — skipping detach-with-grace and
    // aborting the prompt instead of keeping it alive for reconnect. The
    // identity guard, not a flag, is what keeps a stale close from tearing down a
    // fresh reclaim. Covered by connection-registry.test.ts "detachSessionStream
    // is a no-op for a stale stream after reclaim (identity guard)".
    const onPumpSettled = () => {
      if (stream.isClosed) {
        // Transport-closed → detach-with-grace. detachSessionStream logs the
        // detach breadcrumb itself (with the grace window).
        conn.detachSessionStream(sessionId, stream, SESSION_GRACE_MS);
      } else if (conn.sessions.get(sessionId)?.stream === stream) {
        // Pump ended while the stream is still open (subprocess done / iterator
        // error) → the stream is a zombie; full close now. Logged so the
        // operator trail can tell this apart from a transport-close detach.
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} session stream pump ended while open ` +
            `(${logSafe(sessionId)}) — closing`,
        );
        conn.closeSessionStream(sessionId);
      } else {
        // Guard mismatch: a stale stream's pump settled after a newer reclaim
        // already took over. No-op, but log it so the trail isn't silent.
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} session stream pump settled for a superseded ` +
            `stream (${logSafe(sessionId)}) — no-op`,
        );
      }
    };
    void mount.dispatcher
      .pumpSessionEvents(conn, sessionId, ac.signal, lastEventId, eventEpoch)
      .then(onPumpSettled, (err: unknown) => {
        writeStderrLine(
          `qwen serve: ${mount.routeLabel} event pump error (${logSafe(sessionId)}, lastEventId=${
            lastEventId ?? 'none'
          }): ${logSafe(err instanceof Error ? err.message : String(err))}`,
        );
        onPumpSettled();
      });
  };

  app.get(path, (req: Request, res: Response) => {
    handleAcpGet(primaryMount, req, res);
  });

  // ── DELETE /acp ────────────────────────────────────────────────────
  app.delete(path, (req: Request, res: Response) => {
    handleAcpDelete(primaryMount, req, res);
  });

  // ── Phase 4: workspace-qualified ACP (/workspaces/:workspace/acp) ────
  // One dispatcher + connection registry per non-primary runtime, bound to that
  // runtime's bridge / workspace / fsFactory / remember-lane. CDP-bridge
  // runtime-MCP and reverse client-MCP stay primary-only in this milestone;
  // per-runtime device-flow lands in a later milestone.
  const createSecondaryAcpMount = (rt: WorkspaceRuntime): RuntimeAcpMount => {
    const secondaryDispatcherRef: { current?: AcpDispatcher } = {};
    const secondaryRegistry = new ConnectionRegistry(
      (req, clientId) => {
        if (!secondaryDispatcherRef.current) return false;
        return secondaryDispatcherRef.current.cancelAbandonedPermission(
          req,
          clientId,
        );
      },
      (sessionId, clientId) => {
        void rt.bridge
          .detachClient(sessionId, clientId)
          .catch((err: unknown) => {
            writeStderrLine(
              `qwen serve: /workspaces/${rt.workspaceId}/acp detachClient(${sessionId}) failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          });
      },
      opts.maxConnections,
      undefined,
      preAttachBudget,
    );
    const workspaceRememberLane = new WorkspaceRememberTaskLane(
      rt.bridge,
      rt.workspaceCwd,
    );
    const registeredGeneration = opts.workspaceRegistry?.getEntryByWorkspaceId(
      rt.workspaceId,
    )?.current;
    const generationGuard =
      registeredGeneration?.runtime === rt
        ? registeredGeneration.guard
        : rt.generationGuard;
    const secondaryDispatcher = new AcpDispatcher(
      rt.bridge,
      rt.workspaceCwd,
      () => runtimeEffectiveEnv(rt, daemonEnv),
      rt.workspaceService,
      workspaceRememberLane,
      requestedSessionIdAdmission,
      rt.routeFileSystemFactory,
      // Phase 4: secondary mounts share the daemon-global device-flow registry
      // (single instance per daemon; OAuth credentials are global state). The
      // registry's event sink fans out to each trusted bridge, so a secondary
      // ACP client's device_flow calls resolve against a real registry and its
      // events reach that workspace's bridge -- without a per-runtime registry.
      opts.deviceFlowRegistry,
      opts.sessionShellCommandEnabled === true,
      secondaryRegistry,
      archiveCoordinator,
      () => rt.trusted,
      () => (generationGuard ? () => generationGuard.assertOpen() : undefined),
      rt.provenance === 'live-conversation'
        ? opts.liveSessionIsolation
        : undefined,
      rt.sessionRuntimeBaseDir,
      () => ({
        bridge: rt.bridge,
        sessionRuntimeBaseDir: rt.sessionRuntimeBaseDir,
        workspaceId: rt.workspaceId,
      }),
      rt.provenance === 'live-conversation'
        ? opts.standaloneSessionService
        : undefined,
      (cwd) => opts.workspaceRegistry?.getByWorkspaceCwd(cwd) === rt,
      opts.workspaceRegistry,
      opts.executionSandbox,
    );
    secondaryDispatcherRef.current = secondaryDispatcher;
    return {
      primary: false,
      workspaceCwd: rt.workspaceCwd,
      routeLabel: `/workspaces/${logSafe(rt.workspaceId)}/acp`,
      rateLimitScope: rt.workspaceId,
      registry: secondaryRegistry,
      dispatcher: secondaryDispatcher,
      workspaceRememberLane,
      webSockets: new Set(),
      pendingWebSockets: new Set(),
      draining: false,
      ensureChromeDevToolsMcpRegistered: () => {},
      removeChromeDevToolsMcpIfUnused: () => {},
      // Reverse client-MCP over WS is per-runtime: a connection on this
      // workspace's ACP registers client-hosted MCP servers in this runtime's
      // sender registry + bridge only. Only wired when the reverse channel is
      // enabled (mirrors the primary mount).
      clientMcpProviderFactory:
        opts.clientMcpOverWs === true
          ? (connectionId: string) =>
              createClientMcpServerProvider(
                rt.clientMcpSenderRegistry,
                rt.bridge,
                connectionId,
              )
          : undefined,
    };
  };

  const secondaryMounts = new Map<string, RuntimeAcpMount>();
  const drainingWorkspaceIds = new Set<string>();
  const primaryWorkspaceId = opts.workspaceRegistry?.primaryEntry.workspaceId;
  const mountForWorkspace = (
    workspaceId: string,
  ): RuntimeAcpMount | undefined =>
    workspaceId === primaryWorkspaceId
      ? primaryMount
      : secondaryMounts.get(workspaceId);
  const getOrCreateSecondaryMount = (
    rt: WorkspaceRuntime,
  ): RuntimeAcpMount | undefined => {
    if (rt.primary || !rt.trusted || isInternalWorkspaceRuntime(rt)) {
      return undefined;
    }
    const existing = secondaryMounts.get(rt.workspaceId);
    if (existing) return existing;
    const mount = createSecondaryAcpMount(rt);
    if (drainingWorkspaceIds.has(rt.workspaceId)) {
      mount.draining = true;
      mount.workspaceRememberLane.beginDrain();
    }
    secondaryMounts.set(rt.workspaceId, mount);
    return mount;
  };
  for (const rt of opts.workspaceRegistry?.list() ?? []) {
    // Only trusted non-primary runtimes get a mount: untrusted workspaces are
    // rejected (403) before any mount lookup on both the HTTP and WS paths, so
    // allocating a dispatcher/registry/remember-lane for them is pure waste and
    // would pollute the aggregate snapshot with always-zero entries.
    if (!rt.primary && rt.trusted) {
      getOrCreateSecondaryMount(rt);
    }
  }

  // Resolve the mount for a `/workspaces/:workspace/acp` request. Unknown
  // selectors 400 via the shared resolver; untrusted non-primary workspaces are
  // rejected here (no ACP child is spawned). Read/teardown refinement for
  // untrusted workspaces is deferred to a later milestone.
  const resolvePluralMount = (
    req: Request,
    res: Response,
  ): RuntimeAcpMount | null => {
    const workspaceRegistry = opts.workspaceRegistry;
    if (!workspaceRegistry) {
      res.status(400).json({
        error: 'Workspace-qualified ACP is not enabled on this daemon',
        code: 'workspace_mismatch',
      });
      return null;
    }
    const entry = resolveWorkspaceEntryFromParam(workspaceRegistry, req, res);
    if (!entry) return null;
    const rt = entry.current?.runtime;
    if (!rt || (entry.state !== 'active' && entry.state !== 'draining')) {
      sendWorkspaceRuntimeUnavailable(res, entry);
      return null;
    }
    if (!rt.primary && !rt.trusted) {
      res.status(403).json({
        error: `Workspace "${rt.workspaceCwd}" is not trusted.`,
        code: 'untrusted_workspace',
        workspaceCwd: rt.workspaceCwd,
        workspaceId: rt.workspaceId,
      });
      return null;
    }
    if (rt.primary) return primaryMount;
    const mount = getOrCreateSecondaryMount(rt);
    if (!mount) {
      res.status(400).json({
        error: `Workspace "${rt.workspaceCwd}" has no registered ACP mount`,
        code: 'workspace_mismatch',
        workspaceCwd: rt.workspaceCwd,
        workspaceId: rt.workspaceId,
      });
      return null;
    }
    return mount;
  };

  const workspaceQualifiedAcpEnabled = opts.workspaceRegistry !== undefined;
  const pluralAcpPath = '/workspaces/:workspace/acp';
  if (workspaceQualifiedAcpEnabled) {
    app.post(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      return handleAcpPost(mount, req, res);
    });
    app.get(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      handleAcpGet(mount, req, res);
    });
    app.delete(pluralAcpPath, (req: Request, res: Response) => {
      const mount = resolvePluralMount(req, res);
      if (!mount) return;
      handleAcpDelete(mount, req, res);
    });
  }

  // ── WebSocket upgrade (ACP RFD) ────────────────────────────────────
  let wss: WebSocketServer | undefined;
  let upgradeListener:
    | ((req: IncomingMessage, socket: Duplex, head: Buffer) => void)
    | undefined;
  // Last time each `listener@category@address` rejection was logged, how many
  // of that key were dropped since, and how many distinct reasons those
  // dropped attempts carried, so a client stuck in a retry loop cannot flood
  // the journal (see UPGRADE_REJECT_LOG_INTERVAL_MS) while the next line still
  // tells an operator how hard it retried. The key is the category rather than
  // the rendered reason: the reason embeds client-controlled text, which would
  // otherwise mint a fresh key per attempt.
  // Each key keeps at most MAX_UPGRADE_REJECT_REASONS distinct reasons for the
  // window it is suppressed, so a peer varying a client-controlled header
  // cannot grow the payload without bound inside one capped key.
  const upgradeRejectLoggedAt = new Map<
    string,
    { at: number; suppressed: number; reasons: Set<string> }
  >();
  // A Set, not a single server: while Local Control is on, the same app is
  // served by both the primary listener and the LAN listener, and each needs
  // its own `'upgrade'` registration. The `ExtraWsRoute` invariant is
  // unchanged — still exactly ONE listener per server, and still this one.
  const upgradeServers = new Set<import('node:http').Server>();
  const managedTerminalSockets = new Set<Duplex>();
  const upgradeCredentials =
    opts.credentials ?? singleTokenCredentials(opts.token);

  function setupWebSocket(httpServer: import('node:http').Server): void {
    if (disposed || upgradeServers.has(httpServer)) return;
    if (wss) {
      // The `WebSocketServer` is `noServer: true` and therefore server-
      // agnostic, so a second listener reuses it rather than building a
      // parallel one — which would give the LAN its own client set, its own
      // `maxPayload`, and its own shutdown path to get wrong.
      upgradeServers.add(httpServer);
      httpServer.on('upgrade', upgradeListener!);
      return;
    }
    wss = new WebSocketServer({
      noServer: true,
      maxPayload: 10 * 1024 * 1024,
      // Browsers authenticate the upgrade by offering the bearer token as a
      // `qwen-bearer.*` subprotocol (see extractUpgradeBearer). Never echo that
      // secret-bearing value back in the handshake response — select the first
      // non-secret subprotocol instead. The web-shell offers a non-secret
      // marker (`qwen-ws`) alongside the bearer one precisely so there is always
      // a safe value to select: selecting none would make strict WS clients
      // (e.g. the `ws` library) reject the handshake with "Server sent no
      // subprotocol". ACP clients offer no subprotocol, so this is a no-op for
      // them.
      handleProtocols: (protocols) => {
        for (const proto of protocols) {
          if (!proto.startsWith(WS_BEARER_SUBPROTOCOL_PREFIX)) return proto;
        }
        return false;
      },
    });
    upgradeServers.add(httpServer);

    upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (disposed) {
        socket.destroy();
        return;
      }
      const rawAddr =
        (socket as unknown as { remoteAddress?: string }).remoteAddress ??
        'ws-unknown';
      const localPort = (socket as { localPort?: number }).localPort;
      const logReject = (reason: string) => {
        // Key on the rejection category, not the rendered message: four call
        // sites embed client-controlled text (path, Host, Origin, selector),
        // so a client that varies that detail would mint a fresh key per
        // attempt and never be throttled. The full reason still appears in
        // the line that gets written. The listener is part of the key because
        // the primary and Local Control listeners have different credential
        // sets, so one peer's `auth-mismatch` against each must not fold into
        // one line — an operator watching for pairing-token guessing cannot
        // tell which listener was probed otherwise.
        const category = reason.split(' ', 1)[0] || reason;
        const key = `${listenerIdentityOfSocket(socket).kind}@${category}@${rawAddr}`;
        const now = Date.now();
        const last = upgradeRejectLoggedAt.get(key);
        if (
          last !== undefined &&
          now >= last.at &&
          now - last.at < UPGRADE_REJECT_LOG_INTERVAL_MS
        ) {
          last.suppressed += 1;
          // The set is only ever read as a size on the next line; keeping it
          // bounded stops a client-varying header from growing the payload
          // without limit while `MAX_UPGRADE_REJECT_LOG_KEYS` caps the keys.
          if (last.reasons.size < MAX_UPGRADE_REJECT_REASONS) {
            last.reasons.add(reason);
          }
          return;
        }
        // Re-insert so the map stays in least-recently-logged order: a daemon
        // accumulating one entry per rejected client is otherwise unbounded.
        upgradeRejectLoggedAt.delete(key);
        upgradeRejectLoggedAt.set(key, {
          at: now,
          suppressed: 0,
          reasons: new Set(),
        });
        if (upgradeRejectLoggedAt.size > MAX_UPGRADE_REJECT_LOG_KEYS) {
          const oldest = upgradeRejectLoggedAt.keys().next().value;
          if (oldest !== undefined) upgradeRejectLoggedAt.delete(oldest);
        }
        // The count goes in a fixed slot ahead of the free-text reason, and
        // the reason is rendered as a delimited field. The reason embeds
        // client-controlled header text, so anything shape-compatible with the
        // note inside it — `(99999 similar suppressed ...)` — must not read as
        // the real count. `reasons=` counts the distinct reasons folded into
        // this key, so the single reason shown cannot be read as the only one
        // the count belongs to.
        const suppressedPrefix =
          last === undefined || last.suppressed === 0
            ? ''
            : `suppressed=${last.suppressed} reasons=${1 + last.reasons.size} `;
        writeStderrLine(
          `qwen serve: WebSocket upgrade rejected ${suppressedPrefix}(${JSON.stringify(reason)}) from ${rawAddr}`,
        );
      };
      // `/cdp` is the Plan C CDP-tunnel endpoint (issue #5626): a loopback
      // puppeteer client connects to drive a real tab. It reuses the SAME
      // loopback / host-allowlist / auth / CSRF checks below, then upgrades into
      // the CDP glue instead of the ACP handshake. Off unless opted in.
      // Phase 4 security: classify the upgrade path from the RAW request-target
      // rather than `url.pathname`. WHATWG URL normalizes dot-segments, so
      // `/workspaces/%2e%2e/acp` would collapse to `/acp` and silently bind to
      // the primary mount. `rawRequestPathname` keeps it un-normalized and
      // `pluralWorkspaceRawSelector` rejects traversal / backslash / empty
      // selectors for both ACP and Voice workspace-qualified routes.
      const rawPath = rawRequestPathname(req.url);
      const isCdpPath =
        opts.cdpTunnelOverWs === true &&
        opts.cdpTunnelRegistry !== undefined &&
        rawPath === CDP_PATH;
      const managedTerminalUpgrade = opts.managedTerminalUpgrade?.matches(
        rawPath,
      )
        ? opts.managedTerminalUpgrade
        : undefined;
      const extraRoute = opts.extraWsRoutes?.find(
        (route) => route.path === rawPath,
      );
      const pluralRawSelector = workspaceQualifiedAcpEnabled
        ? pluralWorkspaceRawSelector(rawPath, PLURAL_ACP_WS_SUFFIX)
        : null;
      const isPluralAcpShape = pluralRawSelector !== null;
      const pluralVoiceRawSelector = opts.workspaceVoiceConnection
        ? pluralWorkspaceRawSelector(rawPath, PLURAL_VOICE_WS_SUFFIX)
        : null;
      const isPluralVoiceShape = pluralVoiceRawSelector !== null;
      if (
        rawPath !== path &&
        !isCdpPath &&
        !managedTerminalUpgrade &&
        !extraRoute &&
        !isPluralAcpShape &&
        !isPluralVoiceShape
      ) {
        logReject(`unknown-path ${logSafe(rawPath)}`);
        socket.destroy();
        return;
      }

      const fromLoopback = isLoopbackSocket(socket);
      const upgradeListenerIdentity = listenerIdentityOfSocket(socket);
      const host = (req.headers['host'] ?? '').toLowerCase();
      const authenticatedRemoteBind =
        upgradeListenerIdentity.kind === 'primary' &&
        opts.hostname !== undefined &&
        !isLoopbackBind(canonicalHost(opts.hostname)) &&
        !upgradeCredentials.isOpen(upgradeListenerIdentity);

      // Host allowlist: mirror REST surface's hostAllowlist middleware
      // (auth.ts:196). Prevents DNS-rebinding attacks where a malicious
      // domain resolves to 127.0.0.1 and the browser sends the
      // attacker's Host header. Match the full host:port string like
      // the REST middleware does; extract port from the socket.
      if (upgradeListenerIdentity.kind !== 'primary') {
        const authority = upgradeListenerIdentity.authority;
        const browserHost =
          upgradeListenerIdentity.origin === undefined
            ? undefined
            : new URL(upgradeListenerIdentity.origin).host.toLowerCase();
        if (
          authority === undefined ||
          (host !== authority && host !== browserHost)
        ) {
          logReject(`host-not-allowed ${host || '(missing)'}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      } else if (fromLoopback && !authenticatedRemoteBind) {
        const allowed = new Set([
          `localhost:${localPort}`,
          `127.0.0.1:${localPort}`,
          `[::1]:${localPort}`,
          `host.docker.internal:${localPort}`,
        ]);
        if (opts.hostname && isLoopbackBind(opts.hostname)) {
          allowed.add(`${formatHostForAuthority(opts.hostname)}:${localPort}`);
        }
        // RFC 7230 §5.4: browsers omit the port suffix when it matches the
        // scheme default (http→80, https→443). On TLS/port 443 the browser
        // sends `Host: localhost`, which won't match `localhost:443` and
        // every WS upgrade is rejected. Mirror the REST host allowlist
        // (auth.ts) and accept the port-less forms on default ports.
        if (localPort === 80 || localPort === 443) {
          allowed.add('localhost');
          allowed.add('127.0.0.1');
          allowed.add('[::1]');
          allowed.add('host.docker.internal');
          if (opts.hostname && isLoopbackBind(opts.hostname)) {
            allowed.add(formatHostForAuthority(opts.hostname));
          }
        }
        if (!allowed.has(host)) {
          logReject(`host-not-allowed ${host || '(missing)'}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      // CSRF: reject cross-origin WS upgrades. Browser-initiated requests
      // to 127.0.0.1 carry the external origin, so this check must apply
      // to loopback too (CSWSH defence).
      const origin = req.headers['origin'];
      const trustedOAuthOrigin = upgradeCredentials.trustedBrowserOrigin?.(
        upgradeListenerIdentity,
      );
      let isSameOriginForCookie = false;
      if (origin) {
        try {
          const isLoopbackOrigin = isSameLoopbackOrigin(
            origin,
            localPort,
            opts.hostname,
          );
          // `--allow-origin` allowlist, shared with the REST matcher: static
          // origins and loopback port wildcards let an explicitly permitted
          // origin — a browser extension's `chrome-extension://<id>`, or the
          // desktop shell's `http://127.0.0.1:<ephemeral>` — past the CSWSH
          // wall. The `*` literal stays REST-only by design.
          const isAllowlistedOrigin =
            opts.allowedOrigins !== undefined &&
            ('allowsExplicit' in opts.allowedOrigins
              ? opts.allowedOrigins.allowsExplicit(origin, { webSocket: true })
              : originIsExplicitlyAllowed(opts.allowedOrigins, origin));
          const isListenerOrigin =
            upgradeListenerIdentity.kind === 'local-control' &&
            upgradeListenerIdentity.origin === origin.toLowerCase();
          const scheme =
            socket instanceof TLSSocket && socket.encrypted ? 'https' : 'http';
          const isPrimaryOrigin =
            authenticatedRemoteBind &&
            new URL(`${scheme}://${host}`).origin === origin;
          const isOAuthPublicOrigin =
            trustedOAuthOrigin !== undefined && origin === trustedOAuthOrigin;
          isSameOriginForCookie =
            isLoopbackOrigin || isPrimaryOrigin || isOAuthPublicOrigin;
          const allowed =
            upgradeListenerIdentity.kind === 'remote-access'
              ? upgradeListenerIdentity.allowedOrigins?.allows(origin) === true
              : isLoopbackOrigin ||
                isAllowlistedOrigin ||
                isListenerOrigin ||
                isPrimaryOrigin ||
                isOAuthPublicOrigin;
          if (!allowed) {
            logReject(`origin-not-allowed ${origin}`);
            socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
            socket.destroy();
            return;
          }
        } catch {
          logReject('invalid-origin');
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
      }

      if (managedTerminalUpgrade) {
        if (
          upgradeListenerIdentity.kind !== 'primary' ||
          (!fromLoopback && !authenticatedRemoteBind)
        ) {
          logReject('managed-terminal-primary-loopback-required');
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        managedTerminalUpgrade.forward(
          req,
          socket,
          head,
          managedTerminalSockets,
        );
        return;
      }

      // Auth: WS bypasses Express middleware. Same posture as REST:
      // loopback without token = allow; non-loopback/token-mismatch = reject.
      //
      // Scoped to the listener the upgrade arrived on, exactly as the REST
      // gate is: an upgrade reaching the LAN listener must carry the pairing
      // credential, and the runtime token does not satisfy it. Without this
      // the subprotocol path would be a way around the scoping that
      // `bearerAuth` enforces for plain HTTP.
      let desktopRelayClaim: DesktopRelayCredentialClaim | undefined;
      let browserSession: AuthenticatedBrowserSession | undefined;
      if (!upgradeCredentials.isOpen(upgradeListenerIdentity)) {
        // Accept the token from `Authorization` (non-browser clients) or the
        // `qwen-bearer.*` subprotocol (browsers, which can't set Authorization
        // on a WebSocket), or an OAuth browser session cookie paired with a
        // verified same-origin `Origin` header (CSWSH defense).
        const presented = extractUpgradeBearer(req);
        desktopRelayClaim =
          presented && upgradeListenerIdentity.kind === 'primary'
            ? upgradeCredentials.consumeDesktopRelayCredential?.(
                presented,
                rawPath,
              )
            : undefined;
        let authenticated = Boolean(desktopRelayClaim);
        if (!authenticated && presented) {
          if (
            upgradeCredentials.allowsBearer?.(upgradeListenerIdentity) !== false
          ) {
            authenticated = upgradeCredentials.verify(
              presented,
              upgradeListenerIdentity,
            );
          }
        } else if (!authenticated && !presented && isSameOriginForCookie) {
          browserSession = upgradeCredentials.verifyBrowserSession?.(
            req.headers.cookie,
            upgradeListenerIdentity,
          );
          authenticated = Boolean(browserSession);
        }
        if (!authenticated) {
          logReject('auth-mismatch');
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
      } else if (!fromLoopback) {
        logReject('non-loopback-without-token');
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      let browserSessionWs: WebSocket | undefined;
      let browserSessionRevoked = false;
      let unregisterBrowserSessionConnection: (() => void) | undefined;
      // Send the 4401 Close frame, then force teardown if the peer never
      // completes the Close handshake. Without this a revoked session keeps
      // its socket, ACP connection and admission slot for ws's default 30s
      // close timeout. The grace timer is unref'd and cleared on close.
      const teardownRevokedWs = (ws: WebSocket): void => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(4401, 'Session revoked');
          const timer = setTimeout(() => ws.terminate(), 1_000);
          timer.unref?.();
          ws.once('close', () => clearTimeout(timer));
        } else if (ws.readyState === WebSocket.CONNECTING) {
          socket.destroy();
        }
      };
      if (browserSession) {
        unregisterBrowserSessionConnection =
          upgradeCredentials.registerBrowserSessionConnection?.(
            browserSession.id,
            () => {
              browserSessionRevoked = true;
              const ws = browserSessionWs;
              if (!ws) {
                socket.destroy();
                return;
              }
              teardownRevokedWs(ws);
            },
            upgradeListenerIdentity,
          );
        if (unregisterBrowserSessionConnection) {
          socket.once('close', unregisterBrowserSessionConnection);
        }
      }
      const bindBrowserSessionWs = (ws: WebSocket): void => {
        if (!browserSession) return;
        browserSessionWs = ws;
        if (unregisterBrowserSessionConnection) {
          ws.once('close', unregisterBrowserSessionConnection);
        }
        if (browserSessionRevoked) {
          teardownRevokedWs(ws);
        }
      };

      // ── /cdp branch: hand the upgraded socket to the CDP-tunnel glue ──
      if (isCdpPath) {
        wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          bindBrowserSessionWs(ws);
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          attachCdpClient(ws, opts.cdpTunnelRegistry!, writeStderrLine);
        });
        return;
      }

      if (isPluralVoiceShape) {
        let selector: string;
        try {
          selector = decodeURIComponent(pluralVoiceRawSelector!);
        } catch {
          logReject('workspace-selector-decode-error');
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const wsRegistry = opts.workspaceRegistry;
        const runtime = wsRegistry
          ? (wsRegistry.getManagedByWorkspaceId(selector) ??
            (isPortableAbsolutePath(selector)
              ? resolveManagedWorkspaceRuntimeByPathSelector(
                  wsRegistry,
                  selector,
                )
              : undefined))
          : undefined;
        if (!runtime) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (isInternalWorkspaceRuntime(runtime)) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (!runtime.trusted) {
          logReject(`untrusted-workspace ${runtime.workspaceId}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          bindBrowserSessionWs(ws);
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          opts.workspaceVoiceConnection!(runtime, ws, req);
        });
        return;
      }

      // ── Phase 4: resolve the target ACP mount for this upgrade ──
      // Legacy `/acp` binds to the primary mount; `/workspaces/:workspace/acp`
      // resolves the registered runtime's mount. The shared security checks
      // above already ran uniformly; workspace resolution/trust happens only
      // after them, and the raw URL is decoded here (WS bypasses Express).
      let activeMount = primaryMount;
      if (isPluralAcpShape) {
        let selector: string;
        try {
          // Decode only after the shape/traversal checks passed, so decoding
          // cannot reintroduce a `/` or `..` that bypassed classification.
          selector = decodeURIComponent(pluralRawSelector!);
        } catch {
          logReject('workspace-selector-decode-error');
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const wsRegistry = opts.workspaceRegistry;
        if (!wsRegistry) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const rt =
          wsRegistry.getManagedByWorkspaceId(selector) ??
          (isPortableAbsolutePath(selector)
            ? resolveManagedWorkspaceRuntimeByPathSelector(wsRegistry, selector)
            : undefined);
        if (!rt) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        if (isInternalWorkspaceRuntime(rt)) {
          logReject(`workspace-mismatch ${logSafe(selector)}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        const entry = wsRegistry.getEntryByWorkspaceId(rt.workspaceId);
        if (
          !entry ||
          (entry.state !== 'active' && entry.state !== 'draining') ||
          entry.current?.runtime !== rt
        ) {
          logReject(`workspace-unavailable ${rt.workspaceId}`);
          socket.write(
            'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 1\r\n\r\n',
          );
          socket.destroy();
          return;
        }
        if (!rt.primary && !rt.trusted) {
          logReject(`untrusted-workspace ${rt.workspaceId}`);
          socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
          socket.destroy();
          return;
        }
        const resolvedMount = rt.primary
          ? primaryMount
          : getOrCreateSecondaryMount(rt);
        if (!resolvedMount) {
          logReject(`workspace-acp-no-mount ${rt.workspaceId}`);
          socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
          socket.destroy();
          return;
        }
        activeMount = resolvedMount;
      }

      if (extraRoute?.bypassPrimaryDrain !== true && activeMount.draining) {
        logReject(`workspace-draining ${activeMount.routeLabel}`);
        socket.write(
          'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\n\r\n',
        );
        socket.destroy();
        return;
      }

      // Shared stream admission (issue #17554): an ACP WS connection pins a
      // listener slot exactly like an SSE stream. Refuse BEFORE the upgrade
      // so the client sees an HTTP 503, not a successful 101 followed by a
      // close. Extra WS routes (voice etc.) keep their own gates.
      if (!extraRoute) {
        const refusal = evaluateSseAdmission(
          listenerIdentityOfSocket(socket).kind,
          opts.sseAdmissionCaps,
        );
        if (refusal) {
          logReject(
            `sse-connection-limit scope=${refusal.scope} active=${refusal.active} limit=${refusal.limit}`,
          );
          socket.write(
            'HTTP/1.1 503 Service Unavailable\r\nRetry-After: 5\r\n\r\n',
          );
          socket.destroy();
          return;
        }
      }

      wss!.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        bindBrowserSessionWs(ws);
        if (disposed) {
          ws.close(1012, 'Server shutting down');
          return;
        }
        // Non-ACP routes (e.g. voice) own their own protocol — hand the
        // upgraded socket off and skip the ACP initialize handshake.
        if (extraRoute) {
          extraRoute.onConnection(ws, req);
          return;
        }
        // The upgrade req is a raw IncomingMessage; occupancy only reads
        // its socket to resolve the listener tag.
        const releaseWsOccupancy = countSseStream(
          'acpWs',
          req as unknown as Request,
        );
        activeMount.webSockets.add(ws);
        activeMount.pendingWebSockets.add(ws);
        let initialized = false;
        const initTimer = setTimeout(() => {
          if (!initialized) {
            writeStderrLine(
              `qwen serve: ${activeMount.routeLabel} WS initialize timeout (30s) from ${rawAddr}`,
            );
            ws.close(1002, 'Initialize timeout');
          }
        }, 30_000);
        initTimer.unref?.();
        let connRef: AcpConnection | undefined;
        let messageQueue = Promise.resolve();
        // Per-connection client-hosted MCP holder (issue #5626). Created
        // lazily on the first client-MCP frame; disposed on WS close.
        let clientMcp: ClientMcpWsConnection | undefined;
        // In-flight fire-and-forget client-MCP register/unregister dispatches.
        // `mcp_register`/`mcp_unregister` are dispatched off the message queue
        // (not awaited), so a burst would otherwise spawn unbounded concurrent
        // provider round-trips. Capped by MAX_INFLIGHT_MCP_DISPATCH below.
        let clientMcpInflightDispatch = 0;
        // Per-connection CDP-tunnel bridge unregister (Plan C, issue #5626),
        // called on WS close.
        let cdpBridgeUnregister: (() => void) | undefined;
        // The registered CDP bridge endpoint. Its `routeInbound` starts as a
        // no-op and is reassigned by the `/cdp` glue when a puppeteer client binds.
        let cdpEndpoint: CdpBridgeEndpoint | undefined;
        const wsKey = rawAddr.startsWith('::ffff:')
          ? rawAddr.slice(7)
          : rawAddr;

        ws.on('error', (err) => {
          writeStderrLine(
            `qwen serve: ${activeMount.routeLabel} WS error: ${err instanceof Error ? err.message : String(err)}`,
          );
        });

        // Clear handshake state and tear down client-hosted MCP servers when
        // the socket goes away. WsStream's onClose handles ACP teardown.
        ws.on('close', () => {
          clearTimeout(initTimer);
          releaseWsOccupancy();
          activeMount.webSockets.delete(ws);
          activeMount.pendingWebSockets.delete(ws);
          if (clientMcp) {
            void clientMcp.dispose('WS closed').catch(() => {});
            clientMcp = undefined;
          }
          if (cdpBridgeUnregister) {
            cdpBridgeUnregister();
            cdpBridgeUnregister = undefined;
            activeMount.removeChromeDevToolsMcpIfUnused(
              connRef?.connectionId ?? 'cdp-bridge',
            );
          }
        });

        ws.on('message', (rawData: Buffer | string) => {
          messageQueue = messageQueue
            .then(() => handleWsMessage(rawData))
            .catch((err) => {
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} WS message handler error: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
        });

        async function handleWsMessage(
          rawData: Buffer | string,
        ): Promise<void> {
          // A revoked session must not keep driving ACP work while the Close
          // handshake (or the forced-teardown grace timer) is still pending.
          if (browserSessionRevoked) {
            return;
          }
          if (disposed) {
            ws.close(1012, 'Server shutting down');
            return;
          }
          let text: string;
          try {
            text =
              typeof rawData === 'string' ? rawData : rawData.toString('utf8');
          } catch {
            ws.close(1003, 'Only text frames supported');
            return;
          }

          let parsed: unknown;
          try {
            parsed = JSON.parse(text);
          } catch {
            ws.send(
              JSON.stringify(rpcError(null, RPC.PARSE_ERROR, 'Parse error')),
            );
            return;
          }

          if (Array.isArray(parsed)) {
            ws.send(
              JSON.stringify({
                error: 'Batch JSON-RPC not supported',
              }),
            );
            return;
          }

          const frameType =
            parsed !== null && typeof parsed === 'object'
              ? (parsed as { type?: unknown }).type
              : undefined;
          const isClientMcpFrame =
            parsed !== null &&
            typeof parsed === 'object' &&
            ClientMcpWsConnection.isClientMcpFrameType(frameType);
          if (desktopRelayClaim && initialized && !isClientMcpFrame) {
            ws.close(1008, 'Desktop relay credential scope violation');
            return;
          }
          if (desktopRelayClaim && isClientMcpFrame) {
            const frame = parsed as Record<string, unknown>;
            if (
              frame['server'] !== DESKTOP_RELAY_SERVER_NAME ||
              (frameType === 'mcp_register' &&
                frame['sessionId'] !== desktopRelayClaim.sessionId)
            ) {
              ws.send(
                JSON.stringify({
                  type: 'mcp_error',
                  code: 'credential_scope_violation',
                  message:
                    'desktop relay credential is scoped to one server and session',
                }),
              );
              return;
            }
          }
          if (
            activeMount.draining &&
            frameType === 'mcp_message' &&
            clientMcp !== undefined &&
            parsed !== null &&
            typeof parsed === 'object'
          ) {
            // Only replies to requests pending on this connection resolve here.
            const result = await clientMcp.handleFrame(
              parsed as Record<string, unknown>,
            );
            if (result.kind === 'message_resolved') return;
          }
          if (
            activeMount.draining &&
            !(
              connRef !== undefined &&
              (isResponse(parsed) ||
                isRequest(parsed) ||
                isNotification(parsed)) &&
              isActiveDrainCorrelation(activeMount.registry, connRef, parsed)
            )
          ) {
            if (
              opts.cdpTunnelOverWs === true &&
              cdpEndpoint !== undefined &&
              parsed !== null &&
              typeof parsed === 'object' &&
              isCdpInboundFrameType(frameType) &&
              cdpEndpoint.routeInbound(parsed as Record<string, unknown>)
            ) {
              return;
            }
            ws.send(
              JSON.stringify(
                rpcError(
                  isRequest(parsed) ? parsed.id : null,
                  RPC.INTERNAL_ERROR,
                  'Workspace runtime is being removed',
                  {
                    code: 'workspace_draining',
                    workspaceCwd: activeMount.workspaceCwd,
                  },
                ),
              ),
            );
            return;
          }

          // ── Client-hosted MCP frames (issue #5626) ───────────────────
          // These are NOT JSON-RPC envelopes — they carry a `type`
          // discriminator (`mcp_register` / `mcp_message` / `mcp_unregister`)
          // and ride the same WS as the ACP stream. Intercept before
          // `parseInbound` (which would reject them as malformed JSON-RPC).
          if (
            opts.clientMcpOverWs === true &&
            parsed !== null &&
            typeof parsed === 'object' &&
            isClientMcpFrame
          ) {
            // Client-MCP requires an initialized connection (the ACP handshake
            // establishes the connection identity + stream first).
            if (!initialized) {
              ws.send(
                JSON.stringify({
                  type: 'mcp_error',
                  code: 'not_initialized',
                  message: 'initialize the ACP connection before mcp_register',
                }),
              );
              return;
            }

            const frameType = (parsed as { type?: unknown }).type;

            // Rate-limit the reverse client-MCP channel: an initialized client
            // can otherwise spam mcp_register/mcp_unregister (each drives runtime
            // MCP add/remove/discovery) without consuming the daemon's configured
            // mutation budget. mcp_message is a correlation reply on the hot path,
            // so it rides the lighter 'read' tier. Only enforced when a limiter
            // is configured (mirrors the JSON-RPC checkRate block below).
            if (opts.checkRate) {
              const tier: RateLimitTier =
                frameType === 'mcp_message' ? 'read' : 'mutation';
              if (
                !opts.checkRate(workspaceRateLimitKey(activeMount, wsKey), tier)
              ) {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: 'rate_limited',
                    message: 'Rate limit exceeded',
                  }),
                  'client-MCP',
                );
                return;
              }
            }

            if (!clientMcp) {
              // Prefer the per-connection factory (production) so the
              // provider's runtime-MCP mutations are attributed to THIS
              // connection; fall back to the single shared provider (tests).
              // `connRef` is set above once `initialized` is true.
              const provider = activeMount.clientMcpProviderFactory
                ? activeMount.clientMcpProviderFactory(
                    connRef?.connectionId ?? 'ws-unknown',
                  )
                : opts.clientMcpProvider;
              clientMcp = new ClientMcpWsConnection(
                (frame) => safeWsSend(ws, JSON.stringify(frame), 'client-MCP'),
                provider,
              );
            }

            const sendClientMcpAck = (
              result: Awaited<ReturnType<ClientMcpWsConnection['handleFrame']>>,
            ): void => {
              // `message_resolved` correlates a client→daemon response — no
              // ack frame (the awaiting agent request resolves directly).
              // `ignored` is silent. Everything else gets a structured ack.
              if (result.kind === 'registered') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_registered',
                    server: result.server,
                    toolCount: result.toolCount,
                  }),
                  'client-MCP',
                );
              } else if (result.kind === 'unregistered') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_unregistered',
                    server: result.server,
                  }),
                  'client-MCP',
                );
              } else if (result.kind === 'error') {
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: result.code,
                    message: result.message,
                  }),
                  'client-MCP',
                );
              }
            };

            // `mcp_register` / `mcp_unregister` await a provider round-trip
            // that ITSELF needs `mcp_message` response frames delivered on
            // THIS same serialized queue — awaiting it inline would deadlock
            // (responses queued behind the still-in-flight register). Mirror
            // the `session/prompt` pattern: dispatch off the queue and ack when
            // it resolves. NOTE the naming: register/unregister still EXPECT a
            // response frame (`mcp_registered`/`mcp_error`) — they're just
            // dispatched off-queue, not awaited inline. `mcp_message` is itself a
            // synchronous correlation response, so it stays inline (keeps
            // ordering) and needs no ack.
            const dispatchOffQueue = frameType !== 'mcp_message';
            if (dispatchOffQueue) {
              // DoS guard: the dispatch below is NOT awaited, so a burst of
              // register/unregister frames would otherwise spawn unbounded
              // concurrent provider round-trips. Reject once at the cap.
              if (clientMcpInflightDispatch >= MAX_INFLIGHT_MCP_DISPATCH) {
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} client-MCP inflight cap hit (${MAX_INFLIGHT_MCP_DISPATCH}); rejecting ${String(frameType)} frame`,
                );
                safeWsSend(
                  ws,
                  JSON.stringify({
                    type: 'mcp_error',
                    code: 'too_many_inflight',
                    message: `too many concurrent client-MCP registrations (max ${MAX_INFLIGHT_MCP_DISPATCH})`,
                  }),
                  'client-MCP',
                );
                return;
              }

              clientMcpInflightDispatch++;
            }
            const handleP = clientMcp
              .handleFrame(parsed as Record<string, unknown>)
              .then(sendClientMcpAck, (err: unknown) => {
                const message =
                  err instanceof Error ? err.message : String(err);
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} client-mcp frame error: ${message}`,
                );
                // handleFrame normally returns a structured {kind:'error'};
                // this branch is an UNEXPECTED rejection. mcp_register /
                // mcp_unregister callers block on a response frame, so without
                // an mcp_error here they hang. mcp_message is a reply (not a
                // request), so it needs no ack.
                if (dispatchOffQueue) {
                  safeWsSend(
                    ws,
                    JSON.stringify({
                      type: 'mcp_error',
                      code: 'internal_error',
                      message,
                    }),
                    'client-MCP',
                  );
                }
              })
              .finally(() => {
                if (dispatchOffQueue) clientMcpInflightDispatch--;
              });
            if (frameType === 'mcp_message') {
              await handleP;
            }
            return;
          }

          // ── CDP-tunnel frames (Plan C, issue #5626) ──────────────────
          // The extension's `cdp_*` frames on this `/acp` socket are NOT
          // JSON-RPC, so intercept before `parseInbound` and route to the bound
          // `/cdp` reverse link. `routeInbound` is a no-op until a puppeteer
          // client binds.
          if (
            opts.cdpTunnelOverWs === true &&
            cdpEndpoint !== undefined &&
            parsed !== null &&
            typeof parsed === 'object' &&
            isCdpInboundFrameType((parsed as { type?: unknown }).type)
          ) {
            cdpEndpoint.routeInbound(parsed as Record<string, unknown>);
            return;
          }

          const inbound = parseInbound(parsed);
          if (!inbound.ok) {
            ws.send(JSON.stringify(inbound.error));
            return;
          }
          const message = inbound.message;

          if (!initialized) {
            if (!isRequest(message) || message.method !== 'initialize') {
              ws.send(
                JSON.stringify(
                  rpcError(
                    isRequest(message) ? message.id : null,
                    RPC.INVALID_REQUEST,
                    'First message must be initialize',
                  ),
                ),
              );
              ws.close(1002, 'Protocol error');
              return;
            }

            const clientName =
              message.params &&
              typeof message.params === 'object' &&
              !Array.isArray(message.params)
                ? (
                    (message.params as Record<string, unknown>)[
                      'clientInfo'
                    ] as { name?: string } | undefined
                  )?.name
                : undefined;
            if (desktopRelayClaim && clientName !== DESKTOP_RELAY_CLIENT_NAME) {
              ws.send(
                JSON.stringify(
                  rpcError(
                    message.id,
                    RPC.INVALID_REQUEST,
                    'Desktop relay credential requires the desktop relay client',
                  ),
                ),
              );
              ws.close(1008, 'Desktop relay credential scope violation');
              return;
            }

            const conn = activeMount.registry.create(fromLoopback);
            if (conn)
              conn.preserveRunningPromptsOnDisconnect =
                upgradeListenerIdentity.kind === 'remote-access';
            if (!conn) {
              ws.send(
                JSON.stringify(
                  rpcError(
                    message.id,
                    RPC.INTERNAL_ERROR,
                    'Too many connections',
                  ),
                ),
              );
              ws.close(1013, 'Connection cap');
              return;
            }

            const requestedVersion =
              message.params &&
              typeof message.params === 'object' &&
              !Array.isArray(message.params)
                ? (message.params as Record<string, unknown>)['protocolVersion']
                : undefined;

            // WS: single socket serves as conn stream + all session streams.
            const stream = new WsStream(
              ws,
              () => {
                writeStderrLine(
                  `qwen serve: ${activeMount.routeLabel} WS closed (${conn.connectionId.slice(0, 8)})`,
                );
                if (!conn.preserveRunningPromptsOnDisconnect) {
                  activeMount.registry.delete(conn.connectionId);
                  return;
                }
                conn.onSessionGraceExpired = () => {
                  if (
                    !conn.hasLiveSessionStream() &&
                    !conn.hasRecoverableSession()
                  ) {
                    activeMount.registry.delete(conn.connectionId);
                  }
                };
                for (const binding of conn.sessions.values()) {
                  if (binding.stream)
                    conn.detachSessionStream(
                      binding.sessionId,
                      binding.stream,
                      SESSION_GRACE_MS,
                    );
                }
                conn.onSessionGraceExpired();
              },
              () => conn.touch(),
            );
            conn.attachConnStream(stream);

            ws.send(
              JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                result: activeMount.dispatcher.buildInitializeResult(
                  conn.connectionId,
                  requestedVersion,
                ),
              }),
            );

            initialized = true;
            activeMount.pendingWebSockets.delete(ws);
            clearTimeout(initTimer);
            connRef = conn;
            writeStderrLine(
              `qwen serve: ${activeMount.routeLabel} WS established ${conn.connectionId.slice(0, 8)} (loopback=${fromLoopback}, active=${activeMount.registry.size})`,
            );
            // Plan C (issue #5626): register this connection as the active CDP
            // bridge eagerly so a `/cdp` puppeteer client can bind immediately
            // (otherwise the extension never surfaces as the bridge until it
            // sends a `cdp_*` frame, which it won't until attached — a deadlock).
            // Gate on `clientInfo.name`: web UI / Zed agents share this `/acp`
            // endpoint, and an un-gated last-writer-wins would let an agent steal
            // the bridge with `cdp_*` frames it can't answer.
            if (
              activeMount.primary &&
              opts.cdpTunnelOverWs === true &&
              opts.cdpTunnelRegistry !== undefined &&
              clientName === CDP_BRIDGE_CLIENT_NAME
            ) {
              cdpEndpoint = {
                connectionId: conn.connectionId,
                send: (frame: CdpOutboundFrame) =>
                  safeWsSend(ws, JSON.stringify(frame), 'CDP'),
                routeInbound: () => false,
              };
              cdpBridgeUnregister =
                opts.cdpTunnelRegistry.register(cdpEndpoint);
              activeMount.ensureChromeDevToolsMcpRegistered(
                localPort,
                conn.connectionId,
              );
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} connection ${conn.connectionId.slice(0, 8)} registered as CDP bridge`,
              );
            }
            return;
          }

          // Subsequent messages
          const conn = connRef;
          if (!conn || conn.destroyed) {
            ws.send(
              JSON.stringify(
                rpcError(null, RPC.INTERNAL_ERROR, 'Connection lost'),
              ),
            );
            ws.close(1011, 'Connection lost');
            return;
          }

          // Lazy session stream attachment for WS
          if (
            isRequest(message) &&
            message.params &&
            typeof message.params === 'object'
          ) {
            const rawSid = (message.params as Record<string, unknown>)[
              'sessionId'
            ];
            const sid =
              typeof rawSid === 'string'
                ? normalizeSessionIdForLookup(rawSid)
                : rawSid;
            if (typeof sid === 'string' && conn.ownsSession(sid)) {
              const binding = conn.sessions.get(sid);
              if (
                binding &&
                !binding.stream &&
                conn.connStream &&
                !conn.connStream.isClosed
              ) {
                const ac = new AbortController();
                conn.attachSessionStream(sid, conn.connStream, ac);
                const myAbort = ac;
                const cleanupSession = () => {
                  const b = conn.sessions.get(sid);
                  if (b?.stream === conn.connStream && b?.abort === myAbort) {
                    conn.closeSessionStream(sid);
                  }
                };
                void activeMount.dispatcher
                  .pumpSessionEvents(conn, sid, ac.signal)
                  .then(cleanupSession, (err: unknown) => {
                    writeStderrLine(
                      `qwen serve: ${activeMount.routeLabel} WS pump error (${sid}): ${err instanceof Error ? err.message : String(err)}`,
                    );
                    cleanupSession();
                  });
              }
            }
          }

          if (opts.checkRate && isRequest(message)) {
            const m = message.method;
            if (WS_EXEMPT_METHODS.has(m)) {
              // Heartbeat + metadata update: exempt from rate limiting
              // (mirrors REST resolveTier returning null for heartbeat)
            } else {
              const tier: RateLimitTier =
                m === 'session/prompt' || m === '_qwen/session/prompt'
                  ? 'prompt'
                  : WS_READ_METHODS.has(m)
                    ? 'read'
                    : 'mutation';
              if (
                !opts.checkRate(workspaceRateLimitKey(activeMount, wsKey), tier)
              ) {
                ws.send(
                  JSON.stringify(
                    rpcError(
                      message.id,
                      RPC.INTERNAL_ERROR,
                      'Rate limit exceeded',
                    ),
                  ),
                );
                return;
              }
            }
          }

          // Prompt is long-running (minutes); awaiting it would block
          // permission votes and cancel requests queued behind it → deadlock.
          // Fire-and-forget so the message queue stays unblocked.
          const isPrompt =
            isRequest(message) &&
            (message.method === 'session/prompt' ||
              message.method === '_qwen/session/prompt');
          const dispatchP = activeMount.dispatcher
            .handle(conn, message, undefined, fromLoopback)
            .catch((err: unknown) => {
              writeStderrLine(
                `qwen serve: ${activeMount.routeLabel} WS handle error: ${err instanceof Error ? err.message : String(err)}`,
              );
            });
          if (!isPrompt) await dispatchP;
        }
      });
    };
    httpServer.on('upgrade', upgradeListener!);

    writeStderrLine(`qwen serve: /acp WebSocket transport enabled on ${path}`);
  }

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      // Drop the suppression state on the way out, but first write what was
      // held back: a burst that stops right before shutdown otherwise leaves
      // one line that reads like a single probe, and a journal alert keyed on
      // rejection-line rate would miss the 999 attempts behind it.
      for (const [key, entry] of upgradeRejectLoggedAt) {
        if (entry.suppressed === 0) continue;
        writeStderrLine(
          `qwen serve: WebSocket upgrade rejected suppressed=${entry.suppressed} reasons=${1 + entry.reasons.size} (${JSON.stringify(key)}) at shutdown`,
        );
      }
      upgradeRejectLoggedAt.clear();
      if (upgradeListener) {
        for (const server of upgradeServers) {
          server.removeListener('upgrade', upgradeListener);
        }
        upgradeServers.clear();
        upgradeListener = undefined;
      }
      registry.dispose();
      opts.workspaceRememberLane.dispose();
      // Phase 4: dispose every non-primary runtime's ACP connection registry too,
      // so their sweep timers + live connections are torn down on shutdown.
      for (const mount of secondaryMounts.values()) {
        mount.workspaceRememberLane.dispose();
        mount.registry.dispose();
      }
      drainingWorkspaceIds.clear();
      for (const socket of managedTerminalSockets) socket.destroy();
      managedTerminalSockets.clear();
      if (wss) {
        for (const client of wss.clients) {
          client.close(1012, 'Server shutting down');
        }
        wss.close();
        wss = undefined;
      }
    },
    registry,
    beginWorkspaceDrain: (workspaceId) => {
      drainingWorkspaceIds.add(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      mount.draining = true;
      mount.workspaceRememberLane.beginDrain();
    },
    cancelWorkspaceDrain: (workspaceId) => {
      drainingWorkspaceIds.delete(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      mount.draining = false;
      mount.workspaceRememberLane.cancelDrain();
    },
    getWorkspaceActivity: (workspaceId) => {
      const mount = mountForWorkspace(workspaceId);
      return {
        acpConnections:
          (mount?.registry.size ?? 0) + (mount?.pendingWebSockets.size ?? 0),
        memoryTasks: mount?.workspaceRememberLane.pendingCount() ?? 0,
      };
    },
    ensureWorkspaceRememberLane: (workspaceId) => {
      // Match every other entry point in this module: after dispose() the
      // resolver's 503 is the right answer, and creating a mount here would
      // leak a dispatcher/registry/lane nothing will ever tear down.
      if (disposed) return undefined;
      const existing = mountForWorkspace(workspaceId);
      if (existing) return existing.workspaceRememberLane;
      const rt = opts.workspaceRegistry?.getByWorkspaceId(workspaceId);
      if (!rt) return undefined;
      const mount = getOrCreateSecondaryMount(rt);
      return mount?.workspaceRememberLane;
    },
    getWorkspaceRememberLane: (workspaceId) =>
      mountForWorkspace(workspaceId)?.workspaceRememberLane,
    commitWorkspaceRemoval: (workspaceId) => {
      const mount = secondaryMounts.get(workspaceId);
      mount?.workspaceRememberLane.dispose();
    },
    disposeWorkspace: (workspaceId) => {
      drainingWorkspaceIds.delete(workspaceId);
      const mount = mountForWorkspace(workspaceId);
      if (!mount) return;
      if (mount.primary) {
        for (const ws of mount.webSockets) {
          ws.close(1012, 'Workspace runtime reconfigured');
        }
        mount.registry.clear();
        return;
      }
      secondaryMounts.delete(workspaceId);
      try {
        mount.workspaceRememberLane.dispose();
      } finally {
        try {
          for (const ws of mount.webSockets) {
            ws.close(1012, 'Workspace removed');
          }
        } finally {
          mount.registry.dispose();
        }
      }
    },
    getSnapshot: () => {
      const perMount = [
        {
          workspaceId: null as string | null,
          primary: true,
          workspaceCwd: primaryMount.workspaceCwd,
          snap: registry.getSnapshot(),
        },
      ];
      for (const [workspaceId, mount] of secondaryMounts) {
        perMount.push({
          workspaceId,
          primary: false,
          workspaceCwd: mount.workspaceCwd,
          snap: mount.registry.getSnapshot(),
        });
      }
      const preAttach = preAttachBudget.snapshot();
      return {
        connectionCount: perMount.reduce(
          (n, m) => n + m.snap.connectionCount,
          0,
        ),
        connectionStreams: perMount.reduce(
          (n, m) => n + m.snap.connectionStreams,
          0,
        ),
        sessionStreams: perMount.reduce((n, m) => n + m.snap.sessionStreams, 0),
        sseStreams: perMount.reduce((n, m) => n + m.snap.sseStreams, 0),
        wsStreams: perMount.reduce((n, m) => n + m.snap.wsStreams, 0),
        pendingClientRequests: perMount.reduce(
          (n, m) => n + m.snap.pendingClientRequests,
          0,
        ),
        bufferedConnectionFrames: perMount.reduce(
          (n, m) => n + m.snap.bufferedConnectionFrames,
          0,
        ),
        bufferedSessionFrames: perMount.reduce(
          (n, m) => n + m.snap.bufferedSessionFrames,
          0,
        ),
        pendingDeliveryFrames: preAttach.pendingDeliveryFrames,
        preAttach,
        mounts: perMount.map((m) => ({
          workspaceId: m.workspaceId,
          primary: m.primary,
          connectionCount: m.snap.connectionCount,
          wsStreams: m.snap.wsStreams,
          preAttachGuardFailures: m.snap.preAttachGuardFailures,
        })),
        connections: perMount.flatMap((mount) =>
          mount.snap.connections.map((connection) => ({
            ...connection,
            workspaceId: mount.workspaceId,
            workspaceCwd: mount.workspaceCwd,
            primary: mount.primary,
          })),
        ),
      };
    },
    attachServer(server: import('node:http').Server) {
      setupWebSocket(server);
    },
    detachServer(server: import('node:http').Server) {
      if (!upgradeServers.delete(server)) return;
      if (upgradeListener) server.removeListener('upgrade', upgradeListener);
      // Closing the listener does not close sockets already upgraded off it.
      // Local Control's disable must actually cut the phone off — leaving a
      // live ACP socket open would mean the pairing token is revoked but the
      // session it opened continues, which is the opposite of what the user
      // asked for. 1001 "going away" is the honest code: the endpoint is
      // disappearing, and clients treat it as non-retryable.
      if (!wss) return;
      for (const client of wss.clients) {
        const clientSocket = (
          client as unknown as { _socket?: { server?: unknown } }
        )._socket;
        if (clientSocket?.server === server) {
          client.terminate();
        }
      }
    },
  };
}

function headerOf(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * True when the request's KERNEL-stamped peer address is loopback. Mirrors
 * the REST surface's `detectFromLoopback` (NOT derived from forgeable
 * headers like `X-Forwarded-For`). Replicated here rather than imported
 * from `server.ts` to avoid a server↔acp-http import cycle.
 */
function isLoopbackSocket(socket: Duplex): boolean {
  const addr = (socket as unknown as { remoteAddress?: string }).remoteAddress;
  if (typeof addr !== 'string') return false;
  return (
    addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
  );
}

function isLoopbackReq(req: Request): boolean {
  const addr = req.socket?.remoteAddress;
  if (typeof addr !== 'string') return false;
  // Match the REST surface's `detectFromLoopback`: the full 127.0.0.0/8
  // range + the IPv4-mapped block, not just three exact literals (a
  // container peer on 127.0.0.2 is legal loopback).
  return (
    addr === '::1' || addr.startsWith('127.') || addr.startsWith('::ffff:127.')
  );
}
