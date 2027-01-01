/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Client,
  SdkHttpError,
  SSEClientTransport,
  StreamableHTTPClientTransport,
  type GetPromptResult,
  type JSONRPCMessage,
  type ListChangedHandlers,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type SSEClientTransportOptions,
  type StreamableHTTPClientTransportOptions,
  type Transport,
} from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { Client as GenAiMcpClient } from '@modelcontextprotocol/sdk/client/index.js';
import {
  GetPromptResultSchema,
  JSONRPCMessageSchema,
  ListPromptsResultSchema,
  ListResourcesResultSchema,
  ListToolsResultSchema,
  ReadResourceResultSchema,
} from '@modelcontextprotocol/core';
import { parse } from 'shell-quote';
import type { Config, MCPServerConfig } from '../config/config.js';
import {
  AuthProviderType,
  isSdkMcpServerConfig,
} from '../config/mcp-server-config.js';
import { MCP_SERVER_COMMAND_NAME } from '../config/mcp-server-config.js';
import { isLazyMaterializationPathTrusted } from '../config/lazy-materialization-trust.js';
import { validateAgentPluginStdioRuntimePaths } from '../extension/agent-plugins-v1/mcp.js';
import {
  canonicalizeLazyWorktreePath,
  isLazyWorktreeSync,
} from '../services/lazy-worktree-paths.js';
import { DiscoveredMCPTool } from './mcp-tool.js';
import type { McpToolAnnotations } from './mcp-tool.js';
import { McpToolsRefresh } from './mcp-tools-refresh.js';
import { connectWithLegacyFallback } from './mcp-legacy-fallback.js';
import { McpListenKeeper } from './mcp-listen-keeper.js';
import { connectionIdOf } from './mcp-pool-key.js';
import {
  beginNonJsonRpcPost,
  clearNonJsonRpcCaptures,
  deleteNonJsonRpcCapture,
  endNonJsonRpcPost,
  improveMcpNonJsonRpcError,
  isNetworkTransportFailure,
  storeNonJsonRpcCapture,
  safeNonJsonRpcCode,
} from './mcp-non-jsonrpc-capture.js';
export {
  improveMcpNonJsonRpcError,
  isNetworkTransportFailure,
  _setNonJsonRpcCaptureForTest,
  _resetNonJsonRpcCapturesForTest,
  type NonJsonRpcResponseCapture,
} from './mcp-non-jsonrpc-capture.js';
import { SdkControlClientTransport } from './sdk-control-client-transport.js';
import {
  collectExpandedMcpSecretValues,
  resolveProjectMcpServerEnvVars,
} from './mcp-env-resolver.js';
import {
  MCPServerStatus,
  recordMCPServerLastError,
  redactMcpServerError,
  setMCPServerExpandedSecrets,
  updateMCPServerStatus,
} from './mcp-status.js';
export {
  addMCPStatusChangeListener,
  getAllMCPServerStatuses,
  getMCPServerLastError,
  getMCPServerStatus,
  MCPServerStatus,
  recordMCPServerLastError,
  removeMCPServerStatus,
  removeMCPStatusChangeListener,
  setMCPServerExpandedSecrets,
  updateMCPServerStatus,
} from './mcp-status.js';

import type { FunctionDeclaration } from '@google/genai';
import { existsSync } from 'node:fs';
import {
  MCPOAuthProvider,
  type GetValidTokenOptions,
  type MCPOAuthConfig,
  type OAuthRefreshFailureKind,
} from '../mcp/oauth-provider.js';
import { MCPOAuthTokenStorage } from '../mcp/oauth-token-storage.js';
import { OAuthUtils } from '../mcp/oauth-utils.js';
import type { OAuthCredentials } from '../mcp/token-storage/types.js';
import {
  McpOAuthRefreshUnavailableError,
  SilentMcpOAuthClientProvider,
  credentialsBindToConfiguredUrl,
} from '../mcp/silent-oauth-client-provider.js';
export { credentialsBindToConfiguredUrl } from '../mcp/silent-oauth-client-provider.js';
import type { PromptRegistry } from '../prompts/prompt-registry.js';
import type { ResourceRegistry } from '../resources/resource-registry.js';
import {
  getErrorMessage,
  getErrorStatus,
  wrapLazyModuleLoadError,
} from '../utils/errors.js';
import {
  getOrCreateMcpDispatcher,
  loadUndici,
  preloadRuntimeFetchModule,
  resetDispatcherCache,
} from '../utils/runtimeFetchOptions.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  discoveryTimeoutFor,
  runWithTimeout,
} from './mcp-discovery-timeout.js';
import { McpLoginRequiredError } from './mcp-errors.js';
import { isAuthError, retryWithBackoff } from './mcp-retry.js';
import {
  appendStderrContext,
  attachStderrDrain,
  enrichErrorWithStderr,
  getStderrTail,
} from './mcp-stderr-buffer.js';
import { bindWorkspaceRoots } from './mcp-roots.js';
import { normalizePathEnvForWindows } from '../utils/windowsPath.js';
import { sanitizeChildEnv } from '../utils/sanitize-child-env.js';
import type {
  Unsubscribe,
  WorkspaceContext,
} from '../utils/workspaceContext.js';
import type { ToolRegistry } from './tool-registry.js';

/**
 * Callback type for sending MCP messages to SDK servers via control plane
 */
export type SendSdkMcpMessage = (
  serverName: string,
  message: JSONRPCMessage,
) => Promise<JSONRPCMessage>;

export const MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000; // default to 10 minutes
// Auto-negotiation `server/discover` otherwise inherits connect()'s
// timeout (10 minutes here, 60s SDK default). Silent legacy stdio
// servers never answer that probe; cap it so fallback fits inside
// the discovery window. Streamable HTTP probes use half the discovery
// budget instead. SDK v2 fails the connect when an HTTP probe times out
// or gets no usable answer, so `connectWithLegacyFallback` retries on a
// fresh transport. SSE and TCP always use `initialize`.
export const MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS = 5_000;
/** Reserve a full handshake window after a silent stdio discovery probe. */
export const MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS =
  MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS;
export const MCP_APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
export const MCP_APP_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';
/**
 * Upper bound on `tools/list` round-trips for one server. The @google/genai
 * pager this walk replaced stopped after 100 tools, so a 100-page ceiling is
 * never stricter for a server that returns at least one tool per page.
 * Also caps the raw-request prompts/list and resources/list walks (the
 * modern typed helpers page inside the SDK).
 */
export const MCP_MAX_TOOL_LIST_PAGES = 100;

const debugLogger = createDebugLogger('MCP');
const AUTOMATIC_MCP_OAUTH_TIMEOUT_MS = 60_000;
/**
 * Upper bound for the session-termination DELETE in `disconnect()`. The SDK
 * call has no timeout of its own; a live-but-unresponsive server must not
 * hang teardown (see `disconnect()`).
 */
const TERMINATE_SESSION_TIMEOUT_MS = 2_000;

const invocationContextTransports = new WeakSet<Transport>();
const invocationContextClients = new WeakSet<Client>();

function bindInvocationContextPolicy(
  client: Client,
  transport: Transport,
): void {
  invocationContextClients.delete(client);
  if (invocationContextTransports.has(transport)) {
    invocationContextClients.add(client);
  }
}

const STREAMABLE_HTTP_GET_SSE_FALLBACK_STATUSES = new Set([400, 404, 422, 501]);
// F2 (review): the excerpt bound is for TEXT, not for deciding whether to
// capture at all. Real gateway bodies carry trace ids and nested error objects,
// so 512 B was a cliff back to the opaque Zod dump at 513 B. Classification
// gets a larger, still-bounded budget; a body that parses within it still
// yields status + normalized media type + code, never the dump. A body cut at
// the bound whose prefix does not parse stays deliberately unclassified: the
// cut may sit mid-envelope, and a "body truncated" capture for what may be a
// valid JSON-RPC response would be a lie (R1-5).
const NON_JSON_RPC_CLASSIFICATION_BODY_LIMIT = 8_192;
// The MCP undici dispatcher runs with headersTimeout: 0, bodyTimeout: 0
// (see getOrCreateMcpDispatcher in runtimeFetchOptions.ts), and every caller
// of the optional GET/SSE probe is fire-and-forget, so nothing above this
// wrapper will ever time out a body that sends headers but never completes.
// This excerpt is best-effort diagnostics only — bound it so a stalled body
// can't leak a reader/connection for the life of the process.
const STREAMABLE_HTTP_GET_SSE_EXCERPT_TIMEOUT_MS = 2_000;

export function getMcpOAuthDialogInstruction(
  action: 'authenticate' | 're-authenticate',
  mcpServerName: string,
): string {
  return [
    `In interactive Qwen Code sessions, open the /mcp dialog to ${action}`,
    `with MCP server '${mcpServerName}'.`,
    `For headless or SDK usage, configure MCP OAuth with qwen mcp add --oauth-*`,
    `or settings.json, then ${action} once in an interactive session before connecting.`,
  ].join(' ');
}

type SseOAuth401TokenState = 'accepted-token-rejected' | 'unusable' | 'missing';

function getSseOAuth401Message(
  mcpServerName: string,
  tokenState: SseOAuth401TokenState,
): string {
  if (tokenState === 'accepted-token-rejected') {
    return (
      `Stored OAuth token for SSE server '${mcpServerName}' was rejected. ` +
      getMcpOAuthDialogInstruction('re-authenticate', mcpServerName)
    );
  }

  if (tokenState === 'unusable') {
    return (
      `Stored OAuth tokens for SSE server '${mcpServerName}' are expired or could not be refreshed. ` +
      getMcpOAuthDialogInstruction('re-authenticate', mcpServerName)
    );
  }

  return (
    `401 error received for SSE server '${mcpServerName}' without OAuth configuration. ` +
    getMcpOAuthDialogInstruction('authenticate', mcpServerName)
  );
}

/**
 * Read at most NON_JSON_RPC_CLASSIFICATION_BODY_LIMIT bytes for the capture.
 * Three states must stay distinct: a complete body, a body the reader actually
 * cut at the limit (`truncated`), and a body that could not be read at all
 * (`unreadable`, e.g. a stalled or failed stream). Only the first two carry
 * classification evidence; an unreadable body is reported as such rather than
 * being mislabelled truncated. The text is used only for classification and is
 * never surfaced to the user.
 */
async function readResponseBodyForClassification(
  response: Response,
): Promise<
  { text: string; truncated: boolean; unreadable?: boolean } | undefined
> {
  const reader = response.clone().body?.getReader();
  if (!reader) {
    return undefined;
  }
  const limit = NON_JSON_RPC_CLASSIFICATION_BODY_LIMIT;

  const readLoop = async (): Promise<{ text: string; truncated: boolean }> => {
    const decoder = new TextDecoder();
    let body = '';
    let bytesRead = 0;
    let truncated = false;
    while (bytesRead < limit) {
      const { done, value } = await reader.read();
      if (done) {
        body += decoder.decode();
        break;
      }

      const remaining = limit - bytesRead;
      if (value.byteLength > remaining) {
        body += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytesRead += remaining;
        truncated = true;
        reader.cancel().catch(() => {
          // Best-effort cleanup after collecting the bounded excerpt.
        });
        break;
      }

      body += decoder.decode(value, { stream: true });
      bytesRead += value.byteLength;
    }

    if (bytesRead >= limit && !truncated) {
      const { done } = await reader.read();
      if (!done) {
        truncated = true;
        reader.cancel().catch(() => {
          // Best-effort cleanup after collecting the bounded excerpt.
        });
      }
    }

    body += decoder.decode();
    return { text: body.trim(), truncated };
  };

  try {
    return await runWithTimeout(
      readLoop(),
      STREAMABLE_HTTP_GET_SSE_EXCERPT_TIMEOUT_MS,
      'Streamable HTTP GET SSE fallback body excerpt',
    );
  } catch {
    // Timed out or the read failed: we still know the status and the media type,
    // so report the body as unreadable — not truncated — rather than dropping
    // to the Zod dump or claiming the reader cut a body it never read.
    reader.cancel().catch(() => {
      // Best-effort cleanup; the caller still returns the 405 sentinel.
    });
    return { text: '', truncated: false, unreadable: true };
  }
}

function isStreamableHttpGetSseRequest(init?: RequestInit): boolean {
  const method = (init?.method ?? 'GET').toUpperCase();
  if (method !== 'GET') {
    return false;
  }

  const headers = new Headers(init?.headers);
  if (headers.has('last-event-id')) {
    return false;
  }

  const accept = headers.get('accept') ?? '';
  return accept
    .split(',')
    .map((value) => value.split(';')[0].trim().toLowerCase())
    .some((type) => type === 'text/event-stream');
}

const NON_JSON_RPC_MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const NON_JSON_RPC_MEDIA_TYPE_MAX_LENGTH = 128;

/**
 * Normalize a response Content-Type into the safe token that may be quoted in
 * a user-visible error, or `undefined` when the response is not a JSON body.
 *
 * R2-5: the media type is server-controlled text that lands verbatim in model-
 * and user-visible errors, the debug log and the recorded lastError. Admit
 * only a syntactically valid, length-bounded `type/subtype` token. A `+json`
 * suffix still classifies the body as JSON, but a token that fails validation
 * is reported as `unknown` instead of being quoted.
 */
function normalizeNonJsonRpcMediaType(contentType: string): string | undefined {
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/json' && !mediaType.endsWith('+json')) {
    return undefined;
  }
  if (
    mediaType.length > NON_JSON_RPC_MEDIA_TYPE_MAX_LENGTH ||
    !NON_JSON_RPC_MEDIA_TYPE_RE.test(mediaType)
  ) {
    return 'unknown';
  }
  return mediaType;
}

/**
 * Record safe metadata from a 2xx JSON POST body (application/json or a +json
 * structured suffix) that is not a JSON-RPC message, so a later Zod parse
 * failure can identify the response without exposing its contents. Only the
 * HTTP status, normalized MIME type, and an allowlisted machine code cross
 * this boundary; the body itself does not. Reads from a clone (the SDK still
 * consumes the original).
 */
async function captureNonJsonRpcResponse(
  serverName: string,
  serverConfig: MCPServerConfig | undefined,
  response: Response,
): Promise<void> {
  if (response.status < 200 || response.status >= 300) return;
  const contentType = response.headers.get('content-type') ?? '';
  const normalizedContentType = normalizeNonJsonRpcMediaType(contentType);
  if (!normalizedContentType) return;
  const body = await readResponseBodyForClassification(response);
  if (!body) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    if (body.unreadable) {
      // R1-6: a stalled/failed read is not a cut body; report the real state.
      storeNonJsonRpcCapture(serverName, serverConfig, {
        status: response.status,
        contentType: normalizedContentType,
        unreadable: true,
      });
      return;
    }
    if (body.truncated) {
      // R1-5: a truncated prefix with no jsonrpc marker is not evidence of an
      // error envelope — the marker may simply sit past the bound. Leave the
      // body unclassified rather than storing a misleading "body truncated"
      // capture for what may be a valid JSON-RPC response.
      return;
    }
    // A complete body that is not JSON (empty, plain text) is still a
    // non-JSON-RPC response; it is not truncated.
    storeNonJsonRpcCapture(serverName, serverConfig, {
      status: response.status,
      contentType: normalizedContentType,
    });
    return;
  }
  if (typeof parsed !== 'object' || parsed === null) {
    // F4: a scalar body is still a non-JSON-RPC 200 body.
    storeNonJsonRpcCapture(serverName, serverConfig, {
      status: response.status,
      contentType: normalizedContentType,
      truncated: body.truncated || undefined,
    });
    return;
  }
  if (Array.isArray(parsed)) {
    // F3: an array that holds no schema-valid JSON-RPC message is an error
    // envelope, not a JSON-RPC batch. Its length is metadata, not content.
    const hasJsonRpcMessage = parsed.some(
      (item) => JSONRPCMessageSchema.safeParse(item).success,
    );
    if (hasJsonRpcMessage) return;
    storeNonJsonRpcCapture(serverName, serverConfig, {
      status: response.status,
      contentType: normalizedContentType,
      items: parsed.length,
      truncated: body.truncated || undefined,
    });
    return;
  }
  // R2-6: a body is a JSON-RPC message only if it parses against the SDK's own
  // schema. A key-presence check admitted bodies the SDK rejects (a numeric or
  // "1.0" jsonrpc version), which then fell back to the opaque Zod dump with
  // nothing captured.
  if (JSONRPCMessageSchema.safeParse(parsed).success) return;
  // The machine code may sit at the top level ({code: 401}) or nested in a
  // JSON-RPC-shaped error envelope ({jsonrpc: <rejected version>, error:
  // {code: 401}}) — the latter still fails the SDK schema (R2-6) and its
  // error.code is metadata, not content.
  const codeCandidate =
    (parsed as { code?: unknown }).code ??
    (parsed as { error?: { code?: unknown } | null }).error?.code;
  storeNonJsonRpcCapture(serverName, serverConfig, {
    status: response.status,
    contentType: normalizedContentType,
    code: safeNonJsonRpcCode(codeCandidate),
    truncated: body.truncated || undefined,
  });
}

/**
 * Whether the Agent Plugin transport must refuse redirects: it may only reach
 * the address it was configured with, and a configured or bearer credential
 * makes a forwarded 30x a credential leak.
 *
 * The SDK resolves redirects outside the compatibility fetch, against
 * `requestInit.redirect`, so both layers have to be told. Asking the same
 * question in one place keeps them from disagreeing.
 */
function agentPluginForbidsRedirect(
  mcpServerConfig: MCPServerConfig | undefined,
  headers: Headers | undefined,
): boolean {
  return (
    mcpServerConfig?.agentPluginV1 === true &&
    ((mcpServerConfig.headers !== undefined &&
      Object.keys(mcpServerConfig.headers).length > 0) ||
      headers?.has('authorization') === true)
  );
}

/**
 * Wraps fetch to preserve OAuth challenges before the SDK discards response
 * metadata and to normalize conventional "GET not supported" rejections of
 * the optional Streamable HTTP GET SSE request to the SDK's unsupported
 * sentinel: Spring AI rejects it with 400 (#4521), servers with no GET route
 * at all — e.g. the official SDK's stateless
 * `StreamableHTTPServerTransport` behind Express, whose default fallthrough
 * answers 404 — reject it with 404 (#8784). Some gateways map unsupported
 * optional GET requests to 422 or 501; these are normalized too. A raw 405
 * needs no rewriting (the SDK tolerates it natively) and 401 must stay
 * untouched (the OAuth challenge detection above depends on observing it).
 *
 * SDK coupling: `StreamableHTTPClientTransport._startOrAuthSse()` treats a
 * 405 response as "GET SSE unsupported" and continues in POST-only mode.
 * If the SDK changes that non-OK handling, update this wrapper in lockstep.
 */
export function createStreamableHttpCompatibilityFetch(
  mcpServerName: string,
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  mcpServerConfig?: MCPServerConfig,
): typeof fetch {
  return async (input, init) => {
    const requestHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const stopAgentPluginRedirect = agentPluginForbidsRedirect(
      mcpServerConfig,
      requestHeaders,
    );
    const effectiveInit = stopAgentPluginRedirect
      ? { ...init, redirect: 'manual' as const }
      : init;
    const requestMethod = (
      effectiveInit?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const isPost = requestMethod === 'POST';
    if (isPost) {
      // Clear any stale capture so a later, unrelated parse failure cannot be
      // attributed to an earlier response: attribution requires the capture
      // to come from the most recent POST.
      deleteNonJsonRpcCapture(mcpServerName, mcpServerConfig);
      // R1-2: while two POSTs for one server are in flight, a capture cannot
      // be attributed to the request that produced it — the SDK's ZodError
      // boundary carries no request identity. The store is suppressed for the
      // duration of the burst (see storeNonJsonRpcCapture) so neither failure
      // can quote the sibling's response.
      beginNonJsonRpcPost(mcpServerName);
    }
    try {
      const response = await fetchFn(input, effectiveInit);
      if (
        response.status === 401 &&
        mcpServerConfig &&
        supportsMcpOAuth(mcpServerConfig)
      ) {
        setMcpOAuthRequirement(
          mcpServerName,
          mcpServerConfig,
          response.headers.get('www-authenticate') ?? '',
        );
      }
      if (
        !isStreamableHttpGetSseRequest(effectiveInit) ||
        !STREAMABLE_HTTP_GET_SSE_FALLBACK_STATUSES.has(response.status)
      ) {
        if (isPost) {
          await captureNonJsonRpcResponse(
            mcpServerName,
            mcpServerConfig,
            response,
          );
        }
        return response;
      }

      await response.body?.cancel().catch(() => {
        // Best-effort body cleanup before returning a synthetic 405.
      });
      debugLogger.warn(
        `MCP server '${mcpServerName}' rejected the optional Streamable HTTP ` +
          `GET SSE stream with HTTP ${response.status}; continuing without ` +
          `the standalone GET stream. POST request streams remain enabled.`,
      );

      return new Response(null, {
        status: 405,
        statusText: 'Method Not Allowed',
      });
    } finally {
      if (isPost) {
        endNonJsonRpcPost(mcpServerName);
      }
    }
  };
}

// Streamable HTTP servers hold a long-lived GET SSE stream open for the
// lifetime of the connection (the SDK transport opens it after
// `notifications/initialized`, per the MCP spec). Against some servers,
// Node's built-in fetch stalls subsequent same-origin POSTs
// (tools/resources/prompts discovery) behind that stream until the SDK's
// request timeout fires (#7147 — reproduced by the reporter against
// Fastmail's MCP endpoint on Node 26.4). The transport therefore pins
// undici's own fetch with a dedicated dispatcher — both loaded lazily via
// loadUndici() so undici stays out of the eager startup closure (#7264),
// and the dispatcher shared through runtimeFetchOptions so MCP traffic
// honors an explicit --proxy or HTTP(S)_PROXY/NO_PROXY environment and
// uses the same disabled header/body timeouts as the LLM path (#7195).
const mcpUndiciFetch: typeof fetch = (async (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => {
  // preload populates the sync cache the shared dispatcher builders read.
  await preloadRuntimeFetchModule();
  const { fetch: undiciFetch } = await loadUndici();
  return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: getOrCreateMcpDispatcher(),
  });
}) as unknown as typeof fetch;

// Test-only override: unit tests stub `globalThis.fetch`, which the
// dedicated undici fetch above deliberately bypasses. Follows the
// `_reset*ForTest` convention (see utils/cleanup.ts).
let mcpFetchOverrideForTest: typeof fetch | undefined;
export function _setMcpFetchForTest(fn?: typeof fetch): void {
  mcpFetchOverrideForTest = fn;
}

// Test-only: clears the shared dispatcher cache so a test can re-evaluate
// `isTlsVerificationDisabled()` / proxy configuration under a different
// environment. Kept under its historical name; delegates to the shared
// runtimeFetchOptions cache the MCP dispatcher now lives in.
export function _resetMcpFetchDispatcherForTest(): void {
  resetDispatcherCache();
}

function createMcpStreamableHttpFetch(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): typeof fetch {
  return createStreamableHttpCompatibilityFetch(
    mcpServerName,
    mcpFetchOverrideForTest ?? mcpUndiciFetch,
    mcpServerConfig,
  );
}

export type DiscoveredMCPPrompt = Prompt & {
  serverName: string;
  invoke: (params: Record<string, unknown>) => Promise<GetPromptResult>;
};

/**
 * A resource advertised by an MCP server (`resources/list`), tagged with
 * the originating server so the read path (`readMcpResource`) and the
 * `/mcp` view can address it by `(serverName, uri)`. Unlike prompts,
 * resources carry no bound `invoke` closure — they are read on demand by
 * URI via `ToolRegistry.readMcpResource`.
 */
export type DiscoveredMCPResource = Resource & {
  serverName: string;
};

export type McpVersionNegotiation =
  | { mode: 'legacy' }
  | { mode: 'auto'; probe: { timeoutMs: number } };

/**
 * External stdio and Streamable HTTP clients negotiate automatically only when
 * explicitly opted in. Internal, SSE, TCP, and default transports stay on
 * legacy. A config with several endpoints is judged by the one the transport
 * uses: `httpUrl`, then `url`, `tcp`, and `command`.
 */
export function mcpVersionNegotiationFor(
  cfg: MCPServerConfig,
): McpVersionNegotiation {
  if (
    cfg.versionNegotiation !== 'auto' ||
    isSdkMcpServerConfig(cfg) ||
    !(cfg.httpUrl || (cfg.command && !cfg.url && !cfg.tcp))
  ) {
    return { mode: 'legacy' };
  }
  const discoveryTimeoutMs = discoveryTimeoutFor(cfg);
  // A stdio fallback starts the session process cold. An HTTP one reaches the
  // server that is already running, so it may keep half the budget, which also
  // leaves a probe within the 5s remote default.
  const fallbackHeadroomMs = cfg.httpUrl
    ? discoveryTimeoutMs / 2
    : MCP_VERSION_NEGOTIATION_FALLBACK_HEADROOM_MS;
  const probeTimeoutMs = Math.min(
    MCP_VERSION_NEGOTIATION_PROBE_TIMEOUT_MS,
    discoveryTimeoutMs - fallbackHeadroomMs,
  );
  if (probeTimeoutMs <= 0) {
    return { mode: 'legacy' };
  }
  return {
    mode: 'auto',
    probe: { timeoutMs: probeTimeoutMs },
  };
}

export function createMcpClient(
  name: string,
  cfg: MCPServerConfig,
  listChanged?: ListChangedHandlers,
  events?: EventsClientExtension,
  options?: { declareElicitation?: boolean },
): Client {
  return new Client(
    { name, version: '0.0.1' },
    {
      versionNegotiation: mcpVersionNegotiationFor(cfg),
      listChanged,
      extensions: events && [events],
      // Keep listing until the server ends pagination. The SDK still stops on
      // repeated cursors, while its default 64-page cap turns larger valid
      // catalogs into a discovery failure that this module reports as empty.
      listMaxPages: 0,
      capabilities: {
        // Opt-in per caller (#17316 / review R1-2): declaring the
        // capability in the shared factory advertised it for every client
        // this module builds, not just the one that answers
        // elicitation/create. No caller opts in yet; see
        // registerMcpClientHandlers.
        ...(options?.declareElicitation ? { elicitation: {} } : {}),
        extensions: {
          [MCP_APPS_EXTENSION_ID]: {
            mimeTypes: [MCP_APP_RESOURCE_MIME_TYPE],
          },
        },
      },
    },
  );
}

/**
 * Declines `elicitation/create` on an MCP client (#17316).
 *
 * Not wired into `McpClient`. A decline is the protocol's word for an answer
 * the user gave, and a capability-gated server asks only a client that
 * declared the capability, so until the interactive handling lands the
 * shipped client neither declares it nor answers (#17316 R8-1): a tool that
 * worked keeps working instead of ending in a refusal nobody gave. A caller
 * that opts in must both declare the capability (`createMcpClient`) and
 * register this handler.
 */
export function registerMcpClientHandlers(
  client: Client,
  serverName: string,
): void {
  client.setRequestHandler('elicitation/create', async (request) => {
    // The message is server-controlled; JSON.stringify keeps it on one log
    // line (a server cannot forge a record boundary with \n) and cannot
    // plant terminal escape sequences (#17316 reviewer round).
    debugLogger.debug(
      `MCP ELICITATION (${serverName}): declining ` +
        `${JSON.stringify(request.params.message)} — interactive ` +
        `elicitation is not yet wired to the confirmation flow ` +
        `(#17316 follow-up).`,
    );
    return { action: 'decline' };
  });
}

export function getMcpAppResourceUri(tool: {
  _meta?: Record<string, unknown>;
}): string | undefined {
  const ui = tool._meta?.['ui'];
  const nested =
    typeof ui === 'object' && ui !== null && !Array.isArray(ui)
      ? (ui as Record<string, unknown>)['resourceUri']
      : undefined;
  const value = nested ?? tool._meta?.['ui/resourceUri'];
  return typeof value === 'string' && value.startsWith('ui://')
    ? value
    : undefined;
}

function getMcpAppVisibility(tool: {
  _meta?: Record<string, unknown>;
}): readonly string[] | undefined {
  const ui = tool._meta?.['ui'];
  if (typeof ui !== 'object' || ui === null || Array.isArray(ui))
    return undefined;
  const visibility = (ui as Record<string, unknown>)['visibility'];
  if (visibility === undefined) return undefined;
  return Array.isArray(visibility)
    ? visibility.filter((value): value is string => typeof value === 'string')
    : [];
}

/** SEP-1865: omit tools whose visibility does not include `"model"`. */
export function isMcpToolVisibleToModel(tool: {
  _meta?: Record<string, unknown>;
}): boolean {
  const visibility = getMcpAppVisibility(tool);
  return visibility === undefined || visibility.includes('model');
}

/**
 * Enum representing the overall MCP discovery state
 */
export enum MCPDiscoveryState {
  /** Discovery has not started yet */
  NOT_STARTED = 'not_started',
  /** Discovery is currently in progress */
  IN_PROGRESS = 'in_progress',
  /** Discovery has completed (with or without errors) */
  COMPLETED = 'completed',
}

/**
 * Summary thrown when every discovery read came back empty. It is not a cause:
 * the read helpers swallow permanent errors, so the transport's own error
 * callback is the only carrier of why the reads failed.
 */
const DISCOVERY_EMPTY_SENTINEL =
  'No prompts, tools, or resources found on the server.';

export interface McpEventsConnection {
  client: EventsClientExtension;
  connectionId: string;
  /** Whether this very connection is up, whatever the shared status says. */
  connected: boolean;
}

/**
 * A client for a single MCP server.
 *
 * This class is responsible for connecting to, discovering tools from, and
 * managing the state of a single MCP server.
 */
export class McpClient {
  private client: Client;
  private transport: Transport | undefined;
  private status: MCPServerStatus = MCPServerStatus.DISCONNECTED;
  private isDisconnecting = false;
  private statusMuted = false;
  private transportStatusListener?: (status: MCPServerStatus) => void;
  /**
   * captures the most recent error
   * delivered to the SDK Client's `onerror` callback. The pool entry's
   *  silent-drop block (the DISCONNECTED-on-active branch inside
   * `PoolEntry.statusChangeListener`) reads this via
   * `getLastTransportError()` to thread the upstream cause (EPIPE,
   * OAuth 401, server crash) into the `'failed'` event's `lastError`
   * string instead of emitting only the synthetic
   * `'transport disconnected (silent transport drop)'` marker. Reset
   * at the top of `connect()` so a successful reconnect clears stale
   * state. No reset on `disconnect()` — McpClient instances are GC'd
   * at pool entry teardown; field staleness has no observable
   * consumer post-disconnect.
   */
  private lastTransportError?: Error;
  private modernConnection = false;
  /** The transport of the current connection has closed. */
  private transportClosed = false;
  /** The authorization server could not refresh a token just now. */
  private refreshUnavailable = false;
  private instructions: string | undefined;
  private unlistenDirectories?: Unsubscribe;
  /** Re-lists tools on `notifications/tools/list_changed`; one per connection. */
  private toolsRefresh?: McpToolsRefresh;
  /** Reopens a 2026-07-28 connection's listen stream; one per connection. */
  private listenKeeper?: McpListenKeeper;
  /** Tells a connect attempt that a later `connect()` replaced it. */
  private connectAttempts = 0;
  /** The MCP Events client of this connection, when events are active. */
  private readonly events?: Omit<McpEventsConnection, 'connected'>;
  /** How the last discovery listed tools, so that a refresh lists the same way. */
  private lastToolsListing?: {
    cliConfig: Config;
    applyConfigFilters: boolean;
    resources: DiscoveredMCPResource[];
  };

  constructor(
    private readonly serverName: string,
    private readonly serverConfig: MCPServerConfig,
    // Structural subset: McpClient only registers discovered tools/prompts and
    // reads the isolation flag. Accepting a `Pick` lets the pool's unpooled
    // path pass its session-registry views without a full ToolRegistry.
    private readonly toolRegistry: Pick<
      ToolRegistry,
      'registerTool' | 'mcpStatusIsolated'
    > &
      Partial<Pick<ToolRegistry, 'mcpEvents'>>,
    private readonly promptRegistry: Pick<PromptRegistry, 'registerPrompt'>,
    private readonly workspaceContext: WorkspaceContext,
    private readonly debugMode: boolean,
    private readonly sendSdkMcpMessage?: SendSdkMcpMessage,
    private readonly canMaterializeLazyCwd?: (cwd: string) => boolean,
    /** The transport pool owns this client and connects again when it is lost. */
    private readonly pooled = false,
  ) {
    // Agent-scoped registries get no Events: subscriptions belong to the
    // session's main agent.
    if (toolRegistry.mcpEvents && !toolRegistry.mcpStatusIsolated) {
      this.events = {
        client: new EventsClientExtension(),
        connectionId: connectionIdOf(serverName, serverConfig),
      };
    }
    // The SDK only reports the notification: refreshing goes through this
    // module's discovery path, which applies the config filters, the
    // conversion and the duplicate-name rule. The SDK registers its handler
    // only when the server declares the capability, replacing the one below,
    // which serves servers that send the notification without declaring it.
    this.client = createMcpClient(
      `qwen-cli-mcp-client-${this.serverName}`,
      this.serverConfig,
      {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => this.toolsListChanged(),
        },
      },
      this.events?.client,
    );
    this.client.setNotificationHandler?.(
      'notifications/tools/list_changed',
      () => this.toolsListChanged(),
    );
  }

  /**
   * Installs the owner's apply function for this connection's tool refreshes.
   * The owner calls it once it has applied a discovery result; a change the
   * server reported since that discovery started is listed right away.
   */
  onToolsListChanged(apply: (tools: DiscoveredMCPTool[]) => void): void {
    this.toolsRefresh?.install(apply);
  }

  private toolsListChanged(): void {
    if (this.status === MCPServerStatus.CONNECTED) this.toolsRefresh?.notify();
  }

  private async listToolsAgain(): Promise<DiscoveredMCPTool[]> {
    const listing = this.lastToolsListing;
    if (!listing) throw new Error('no discovery to repeat');
    const { tools } = await runWithTimeout(
      discoverToolsWithMetadata(
        this.serverName,
        this.serverConfig,
        this.client,
        listing.cliConfig,
        { applyConfigFilters: listing.applyConfigFilters, relist: true },
      ),
      discoveryTimeoutFor(this.serverConfig),
      `tools/list after '${this.serverName}' reported a change`,
    );
    return applyListingAppResourceUi(tools, listing.resources);
  }

  /**
   * Connects to the MCP server.
   */
  async connect(): Promise<void> {
    this.isDisconnecting = false;
    const attempt = ++this.connectAttempts;
    this.listenKeeper?.stop();
    this.listenKeeper = undefined;
    this.unlistenDirectories?.();
    this.unlistenDirectories = undefined;
    invocationContextClients.delete(this.client);
    clearMcpOAuthRequirement(this.serverName, this.serverConfig);
    // clear stale upstream error from
    // any prior connect/disconnect cycle. The silent-drop reader
    // is otherwise satisfied by `undefined` and falls back to the
    // synthetic marker — but a stale error from a previous incarnation
    // would mis-attribute a fresh transport drop to an old cause.
    this.lastTransportError = undefined;
    this.modernConnection = false;
    this.transportClosed = false;
    this.toolsRefresh?.close();
    this.toolsRefresh = new McpToolsRefresh(
      () => this.listToolsAgain(),
      (error) =>
        debugLogger.warn(
          `MCP server '${this.serverName}' reported a change to its tools, but refreshing them failed; keeping the previous tools: ${redactMcpServerError(this.serverName, getErrorMessage(error))}`,
        ),
    );
    // A capture belongs to one incarnation of the connection. Re-pointing a
    // server (new URL/config) must not leave a previous endpoint's metadata
    // available to a later parse failure.
    clearNonJsonRpcCaptures(this.serverName);
    this.updateStatus(MCPServerStatus.CONNECTING);
    // This attempt's transport, held locally: `this.transport` still points at
    // the previous incarnation when the factory itself throws, which would
    // decorate a fresh configuration error with an old crash's stderr tail.
    let attemptTransport: Transport | undefined;
    try {
      const created = await this.createTransport();
      // Creating a transport can take time (an OAuth token refresh). A
      // disconnect in that window found no transport to close, so the
      // transport must not be started now: nobody would close it later.
      if (this.isDisconnecting || attempt !== this.connectAttempts) {
        try {
          await created.close();
        } catch {
          /* best effort */
        }
        throw new Error('Connection closed');
      }
      attemptTransport = created;
      this.transport = attemptTransport;

      this.client.onerror = (error) => {
        // Legacy Streamable HTTP can wrap a JSON-RPC -32601 response in a
        // transport error. Discovery treats that response as an absent
        // optional method, so it must not poison the healthy connection.
        if (this.isDisconnecting || isBenignMcpMethodNotFound(error)) {
          return;
        }
        const enriched = enrichErrorWithStderr(
          error,
          attemptTransport,
          getErrorMessage(error),
        );
        // capture the upstream error
        // BEFORE the synchronous `updateStatus(DISCONNECTED)` cascades
        // to PoolEntry's statusChangeListener. The listener's
        // silent-drop block reads `lastTransportError` inline; setting
        // it ahead of `updateStatus` guarantees the field is populated
        // by the time the listener fires.
        const surfacedError = improveMcpNonJsonRpcError(
          this.serverName,
          enriched.error,
          this.serverConfig,
        );
        this.lastTransportError = surfacedError;
        if (this.publishesMcpStatus) {
          recordMCPServerLastError(
            this.serverName,
            surfacedError === enriched.error
              ? enriched.message
              : surfacedError instanceof Error
                ? surfacedError.message
                : getErrorMessage(surfacedError),
          );
        }
        // Use getErrorMessage (not `error.toString()`) so the underlying
        // syscall behind opaque wrappers like undici's `TypeError: fetch
        // failed` (e.g. `ECONNREFUSED`, a proxy `502`) is surfaced instead of
        // a bare "fetch failed". Critical for diagnosing local-server /
        // proxy connectivity issues.
        debugLogger.error(
          `MCP ERROR (${this.serverName}): ${redactMcpServerError(
            this.serverName,
            surfacedError === enriched.error
              ? enriched.message
              : getErrorMessage(surfacedError),
          )}`,
        );
        // On a 2026-07-28 connection the SDK also reports errors it recovers
        // from (a stdout line it skips, a stream it reopens, a listen stream
        // it could not open); that connection ends when its transport closes,
        // which `onclose` handles, or when its listen stream cannot be
        // reopened, which `listenKeeper` reports. The SDK reports a failed
        // listen open inside its `connect()`, before `modernConnection` is
        // set, so ask it too.
        if (
          !this.modernConnection &&
          this.client.getProtocolEra?.() !== 'modern'
        ) {
          this.updateStatus(MCPServerStatus.DISCONNECTED);
        }
      };

      // Set before `bindWorkspaceRoots`, which chains onto it. Outside the
      // pool, legacy connections keep their status on a close: the next
      // failed request reconnects them.
      this.client.onclose = () => {
        this.transportClosed = true;
        const reported =
          this.modernConnection ||
          (this.pooled && this.status === MCPServerStatus.CONNECTED);
        if (this.isDisconnecting || !reported) {
          return;
        }
        // The stderr tail explains a crash better than any earlier error.
        this.connectionLost(
          enrichErrorWithStderr(
            undefined,
            attemptTransport,
            'Connection closed',
          ),
        );
      };

      this.unlistenDirectories = bindWorkspaceRoots(
        this.client,
        this.workspaceContext,
      );

      await connectWithLegacyFallback(
        this.client,
        attemptTransport,
        { timeout: this.serverConfig.timeout },
        async (probeError) => {
          const superseded = () =>
            this.isDisconnecting || attempt !== this.connectAttempts;
          if (superseded()) throw probeError;
          // Creating an OAuth transport can refresh a token, which takes time.
          const fresh = await this.createTransport();
          if (superseded()) {
            await fresh.close().catch(() => {});
            throw probeError;
          }
          attemptTransport = fresh;
          this.transport = fresh;
          return fresh;
        },
      );
      // A 2026-07-28 `connect()` resolves even when the transport closed
      // while it waited for the listen stream to be acknowledged.
      if (this.transportClosed) {
        throw new Error('Connection closed');
      }
      this.modernConnection = this.client.getProtocolEra?.() === 'modern';
      this.instructions = this.client.getInstructions();
      bindInvocationContextPolicy(this.client, this.transport);

      this.updateStatus(MCPServerStatus.CONNECTED);
      this.keepListenStreamOpen(attemptTransport);
    } catch (error) {
      const enriched = enrichErrorWithStderr(
        error,
        attemptTransport,
        getErrorMessage(error),
      );
      // A later connect() owns the shared state now; leave it alone.
      if (attempt !== this.connectAttempts) throw enriched.error;
      this.unlistenDirectories?.();
      this.unlistenDirectories = undefined;
      this.instructions = undefined;
      if (
        hasNetworkTransport(this.serverConfig) &&
        supportsMcpOAuth(this.serverConfig)
      ) {
        const key = oauthRecoveryKey(this.serverName, this.serverConfig);
        const oauthChallenge = getMcpOAuthChallengeFromError(error);
        if (oauthChallenge.confirmed401) {
          setMcpOAuthRequirement(
            this.serverName,
            this.serverConfig,
            oauthChallenge.wwwAuthenticate,
          );
        } else {
          mcpServerOAuthProbeCandidates.add(key);
        }
      }
      // Preserve the cause: the manager's discovery catch swallows this
      // error (best-effort discovery), leaving the status registry's enum as
      // the only other witness. Recording it before `updateStatus` lets
      // status listeners and consumers (`qwen mcp reconnect`, `/mcp`) read the
      // cause immediately instead of a bare "status: disconnected" (#9944).
      // Same guard as `updateStatus()`: a late rejection from a doomed
      // in-flight connect (server disabled/removed mid-connect) must not
      // resurrect a cause entry that `removeMCPServerStatus` already dropped.
      const surfacedError = improveMcpNonJsonRpcError(
        this.serverName,
        enriched.error,
        this.serverConfig,
      );
      if (!this.isDisconnecting) {
        // `onerror` may already hold a more specific transport cause for this
        // same attempt; keep it rather than flattening it to the connect error.
        if (!this.lastTransportError) {
          this.lastTransportError = surfacedError;
        }
        if (this.publishesMcpStatus) {
          recordMCPServerLastError(
            this.serverName,
            surfacedError === enriched.error
              ? enriched.message
              : surfacedError instanceof Error
                ? surfacedError.message
                : getErrorMessage(surfacedError),
          );
        }
      }
      this.updateStatus(MCPServerStatus.DISCONNECTED);
      throw this.refreshUnavailableError(error) ?? surfacedError;
    }
  }

  /**
   * Discovers tools and prompts from the MCP server.
   *
   * On error, the client's status is flipped to DISCONNECTED before the
   * error is re-thrown. Without this, a server that connects successfully
   * but then crashes (or returns no tools, or whose `tools/list` call
   * rejects) would remain `CONNECTED` in the global status registry, and
   * `Config.getFailedMcpServerNames()` — which filters by
   * `status !== CONNECTED` — would silently omit it from the
   * non-interactive failure banner. The caller (manager) still catches
   * and logs; we just need the status registry to reflect reality.
   *
   * @param opts.preserveStatusOnFailure Leave the status untouched when
   *   discovery fails, instead of flipping it to DISCONNECTED. For callers
   *   that hold a live transport which must outlive a discovery failure —
   *   the `readResource` lazy-spawn path, where `readResource()` itself
   *   refuses to serve a non-CONNECTED client, so the flip would turn a
   *   best-effort discovery into a failed read. Defaults to `false`.
   */
  async discover(
    cliConfig: Config,
    opts?: { preserveStatusOnFailure?: boolean; discoveryStartedAt?: number },
  ): Promise<void> {
    // legacy
    // `discover()` path (used by non-pool sessions and any direct
    // McpClient consumers) MUST apply config filters at discovery
    // time — pre-PR `this.discoverTools(cliConfig)` defaulted
    // `applyConfigFilters` to `true`, so `trust: true` server config
    // → tool's trust set; `includeTools`/`excludeTools` filtered out
    // disallowed tools. The refactor routed `discover()` through
    // `discoverAndReturn` which used to hardcode
    // `{ applyConfigFilters: false }` (matching pool semantics where
    // `SessionMcpView.applyTools` is the authoritative filter), but
    // that broke the legacy path: trust silently became `undefined`
    // (operators saw unexpected permission prompts) and include/
    // exclude filters were ignored. Now `discoverAndReturn` defaults
    // to applying filters; pool callers explicitly opt out.
    const { tools, prompts, resources } = await this.discoverAndReturn(
      cliConfig,
      {
        preserveStatusOnFailure: opts?.preserveStatusOnFailure,
        discoveryStartedAt: opts?.discoveryStartedAt,
      },
    );
    // The owner disconnected this client while it was listing: what the
    // session holds for this server name is no longer this client's to set.
    if (this.isDisconnecting) {
      throw new Error(
        `MCP server '${this.serverName}' was disconnected during discovery.`,
      );
    }
    for (const tool of tools) {
      this.toolRegistry.registerTool(tool);
    }
    for (const prompt of prompts) {
      this.promptRegistry.registerPrompt(prompt);
    }
    // Resources are registered via the Config-owned `ResourceRegistry`
    // rather than a constructor-injected field. `this.promptRegistry` is
    // already `cliConfig.getPromptRegistry()` on this non-pool path, so
    // this is the same single global registry — fetching it here avoids
    // threading a 4th registry through all ~20 `new McpClient(...)` sites.
    //
    // Clear-then-register makes re-discovery (health-monitor reconnect,
    // incremental settings-change discovery) idempotent: a resource the
    // server dropped between discoveries must not linger in the registry.
    // Mirrors `SessionMcpView.applyResources`' remove-then-register on the
    // pool path.
    //
    // Guard on `resources.length > 0`: `listMcpResources` swallows ALL errors
    // (including transient network failures / timeouts) and returns [], so an
    // unconditional clear would silently purge a server's resources whenever a
    // `resources/list` call transiently fails while tools/prompts succeed. We
    // only replace the set when we actually got one back. (Trade-off: a server
    // that legitimately drops to zero resources keeps the stale set until a
    // non-empty discovery — far less harmful than wiping good resources.)
    const resourceRegistry = cliConfig.getResourceRegistry();
    if (resources.length > 0) {
      resourceRegistry.removeResourcesByServer(this.serverName);
      for (const resource of resources) {
        resourceRegistry.registerResource(resource);
      }
    }
  }

  /**
   * Pure discovery — returns tools and prompts WITHOUT registering them.
   *
   * pool path: a single shared `McpClient` produces this
   * snapshot once; per-session `SessionMcpView` instances each
   * register a filtered/decorated copy into their own registries.
   *
   * Behavior mirrors `discover()` for error handling: status flips to
   * DISCONNECTED on any failure (so the global status registry +
   * `getFailedMcpServerNames()` reflect reality), then re-throws.
   * `opts.preserveStatusOnFailure` opts out of the flip.
   *
   * Returns the same combined "no prompts or tools" error that `discover()`
   * raised previously, so callers that distinguish "server up but empty" from
   * "server down" still get the right signal.
   *
   * @param opts.applyConfigFilters Whether to apply `includeTools` /
   *   `excludeTools` filtering and set the `trust` field on returned
   *   tools at discovery time. Defaults to `true` (legacy `discover()`
   *   semantics). Pool callers pass `false` because per-session
   *   `SessionMcpView.applyTools` is the authoritative filter
   *   (otherwise pool-mode trust + filtering would apply twice
   *   inconsistently across sessions).
   * @param opts.preserveStatusOnFailure Skip the DISCONNECTED flip.
   *   See `discover()`. Defaults to `false`.
   * @param opts.discoveryStartedAt When the caller's discovery timer
   *   started, if before `connect()`; paging counts from it.
   */
  async discoverAndReturn(
    cliConfig: Config,
    opts?: {
      applyConfigFilters?: boolean;
      preserveStatusOnFailure?: boolean;
      discoveryStartedAt?: number;
    },
  ): Promise<{
    tools: DiscoveredMCPTool[];
    prompts: DiscoveredMCPPrompt[];
    resources: DiscoveredMCPResource[];
  }> {
    if (this.status !== MCPServerStatus.CONNECTED) {
      throw new Error('Client is not connected.');
    }

    // This listing covers every tool change reported until now.
    this.toolsRefresh?.listingStarted();
    try {
      // Prompts, resources, and tools are independent reads with no data
      // dependency; run them concurrently (the SDK client multiplexes
      // requests by JSON-RPC id) to save round-trips per server at startup.
      // Each helper retries transient errors internally, then swallows
      // permanent errors and returns [], so Promise.all never rejects here.
      let listingFailed = false;
      let refusal: Error | undefined;
      const onFailure = (error?: unknown) => {
        listingFailed = true;
        if (this.pooled && isAuthError(error)) refusal = error as Error;
      };
      const pageOptions = {
        ...discoveryPageOptions(this.serverConfig, opts?.discoveryStartedAt),
        onFailure,
      };
      const [prompts, resources, toolDiscovery] = await Promise.all([
        listMcpPrompts(this.serverName, this.client, pageOptions),
        listMcpResources(this.serverName, this.client, pageOptions),
        discoverToolsWithMetadata(
          this.serverName,
          this.serverConfig,
          this.client,
          cliConfig,
          { applyConfigFilters: opts?.applyConfigFilters ?? true, onFailure },
        ),
      ]);
      if (this.pooled && this.transportClosed) {
        // The catalog of a closed connection is of no use. It still tells
        // whether the server grants access, which makes the close the failure.
        const hasAccess =
          prompts.length > 0 ||
          resources.length > 0 ||
          toolDiscovery.tools.length > 0 ||
          toolDiscovery.hadVisibilityFilteredTools;
        throw (
          [refusal, this.lastTransportError].find(
            (cause) => cause && !(hasAccess && isAuthError(cause)),
          ) ?? new Error('Connection closed')
        );
      }
      const tools = applyListingAppResourceUi(toolDiscovery.tools, resources);

      if (
        prompts.length === 0 &&
        tools.length === 0 &&
        resources.length === 0 &&
        !toolDiscovery.hadVisibilityFilteredTools &&
        // A server may offer nothing but events. A failed listing also comes
        // back empty, and says nothing about what the server offers.
        (listingFailed || !this.events?.client.supported)
      ) {
        throw refusal ?? new Error(DISCOVERY_EMPTY_SENTINEL);
      }

      this.lastToolsListing = {
        cliConfig,
        applyConfigFilters: opts?.applyConfigFilters ?? true,
        resources,
      };
      // A 2025-protocol client also counts as disconnected after an error that
      // the listing recovered from. It would not report the real loss then.
      if (this.pooled && !this.isDisconnecting) {
        this.updateStatus(MCPServerStatus.CONNECTED);
      }
      return { tools, prompts, resources };
    } catch (error) {
      const surfacedError = improveMcpNonJsonRpcError(
        this.serverName,
        error,
        this.serverConfig,
      );
      // Same carrier as `connect()`'s catch: the manager swallows this error
      // for best-effort discovery; keep the cause retrievable for status
      // consumers (issue #9944). Gated like the status write so a server
      // removed mid-discovery doesn't get an orphan cause entry resurrected.
      if (!this.isDisconnecting && this.publishesMcpStatus) {
        // The empty-discovery summary must not overwrite the specific cause the
        // transport already reported for this episode (a remote transport that
        // 500s every read records it via `onerror`, then all reads return []).
        const keepsTransportCause =
          getErrorMessage(error) === DISCOVERY_EMPTY_SENTINEL &&
          this.lastTransportError !== undefined;
        if (!keepsTransportCause) {
          recordMCPServerLastError(
            this.serverName,
            surfacedError === error
              ? enrichErrorWithStderr(
                  error,
                  this.transport,
                  getErrorMessage(error),
                ).message
              : surfacedError instanceof Error
                ? surfacedError.message
                : getErrorMessage(surfacedError),
          );
        }
      }
      // Skipped for `preserveStatusOnFailure` callers: "discovery found
      // nothing" is not "the transport is down" — a transient list blip is
      // indistinguishable from a server that advertises nothing, and the
      // lazy-spawn read path's `readResource()` refuses to serve a client
      // this flip just marked DISCONNECTED.
      if (!opts?.preserveStatusOnFailure) {
        this.updateStatus(MCPServerStatus.DISCONNECTED);
      }
      throw this.refreshUnavailableError(error) ?? surfacedError;
    }
  }

  /**
   * Disconnects from the MCP server.
   *
   * For a session-scoped client the intentional DISCONNECTED status update
   * must reach the global registry — `getFailedMcpServerNames()` filters on
   * `status !== CONNECTED` and the Footer's MCP health pill subscribes to the
   * registry. Going through `updateStatus()` would have it swallowed by the
   * `isDisconnecting` guard whose only purpose is to suppress LATE writes
   * from a stale `connect()` catch. We therefore write the local field and
   * the global registry directly, then flip `isDisconnecting = true` to
   * shut down propagation from any in-flight `connect()` / `discover()`
   * whose catch will fire after the transport has been torn down.
   */
  async disconnect(opts?: { suppressStatusUpdate?: boolean }): Promise<void> {
    // Set the local status BEFORE flipping `isDisconnecting`. A concurrent
    // `discover()` reading `this.status` would otherwise see the stale
    // CONNECTED value and try to register tools that we're about to drop.
    this.status = MCPServerStatus.DISCONNECTED;
    if (this.publishesMcpStatus && !opts?.suppressStatusUpdate) {
      updateMCPServerStatus(this.serverName, MCPServerStatus.DISCONNECTED);
    }
    this.isDisconnecting = true;
    this.toolsRefresh?.close();
    this.listenKeeper?.stop();
    this.listenKeeper = undefined;
    this.unlistenDirectories?.();
    this.unlistenDirectories = undefined;
    // The connection is over; a capture from it must not be attributed to a
    // later incarnation of the same server name.
    clearNonJsonRpcCaptures(this.serverName);
    if (this.transport) {
      // Streamable HTTP only: the SDK's `transport.close()` aborts local
      // state but leaves the server-side session alive. Per spec, a client
      // that no longer needs a session SHOULD terminate it explicitly
      // (`terminateSession()` sends the DELETE). Without this, a session we
      // abandon keeps occupying the server: single-session HTTP servers
      // then reject every later `initialize` with "Server already
      // initialized" (issue #9944 — e.g. the internal reconnect path or a
      // later `qwen mcp reconnect` can never recover them), and
      // multi-session servers accumulate orphaned sessions. Best-effort —
      // a dead/unreachable server must not block teardown. Must run BEFORE
      // `close()` aborts the transport's request machinery.
      const streamableTransport = this.transport as {
        terminateSession?: () => Promise<void>;
      };
      if (typeof streamableTransport.terminateSession === 'function') {
        try {
          // Bound the DELETE: the SDK's `terminateSession()` has no timeout
          // of its own (the MCP undici dispatcher runs with
          // `headersTimeout: 0, bodyTimeout: 0`), and the transport's abort
          // controller is only aborted by `close()` below — after this
          // await. A live-but-unresponsive server would otherwise hang
          // `disconnect()` (and every teardown caller) indefinitely. On
          // timeout `runWithTimeout` rejects into the catch below (logged,
          // then falls through to `close()`, which aborts the still-in-flight
          // request) — same contract as the pool spawn/restart bounds.
          await runWithTimeout(
            streamableTransport.terminateSession(),
            TERMINATE_SESSION_TIMEOUT_MS,
            `terminateSession for server '${this.serverName}'`,
          );
        } catch (error) {
          debugLogger.debug(
            `Could not terminate MCP session for server '${this.serverName}' during disconnect (continuing): ${redactMcpServerError(this.serverName, getErrorMessage(error))}`,
          );
        }
      }
      await this.transport.close();
    }
    this.client.close();
    this.instructions = undefined;
  }

  /**
   * Returns the current status of the client.
   */
  getStatus(): MCPServerStatus {
    return this.status;
  }

  getDirectClient(): Client {
    return this.client;
  }

  /**
   * The OS pid of the spawned MCP child process, if this is a stdio
   * transport and the child is currently alive. Returns `undefined`
   * for remote transports (sse / http / websocket) and for stdio
   * transports that have not yet connected or have already exited.
   *
   * `PoolEntry.forceShutdown` reads this to enumerate
   * descendant pids (via `listDescendantPids`) before calling
   * `client.disconnect()`, so wrapper processes like
   * `npx @modelcontextprotocol/server-X` and `uvx ...` don't leak.
   */
  getTransportPid(): number | undefined {
    const t = this.transport as { pid?: number | null } | undefined;
    if (!t || typeof t.pid !== 'number' || t.pid <= 0) return undefined;
    return t.pid;
  }

  /**
   * expose the most recent SDK Client
   * `onerror` payload so PoolEntry's silent-drop block can thread
   * the upstream cause (EPIPE, OAuth 401, server-side crash) into the
   * `'failed'` event's `lastError` string. Returns `undefined` if no
   * error has been observed since the last `connect()`. Caller falls
   * back to the synthetic marker on `undefined`. Population site: the
   * `client.onerror` arrow inside `connect()` (this file). Consumer:
   * the silent-drop block inside `PoolEntry.statusChangeListener`.
   */
  getLastTransportError(): Error | undefined {
    return this.lastTransportError;
  }

  getInstructions(): string | undefined {
    return this.instructions;
  }

  getEvents(): McpEventsConnection | undefined {
    return (
      this.events && {
        ...this.events,
        connected: this.status === MCPServerStatus.CONNECTED,
      }
    );
  }

  clearOAuthState(): void {
    clearMcpOAuthRequirement(this.serverName, this.serverConfig);
  }

  async readResource(
    uri: string,
    options?: { signal?: AbortSignal },
  ): Promise<ReadResourceResult> {
    if (this.status !== MCPServerStatus.CONNECTED) {
      throw new Error('Client is not connected.');
    }

    // No `getServerCapabilities()?.resources` precheck, to match the lenient
    // `listMcpResources` discovery path: a server that answers `resources/list`
    // but under-declares the `resources` capability would otherwise have its
    // resources discovered, listed in `/mcp`, and offered in `@server:`
    // completion, yet fail on read with a misleading "does not support
    // resources" error. The v2 typed helper skips the wire request when the
    // capability is omitted, so modern sessions use it only when `resources`
    // is declared; otherwise we issue the same raw request as the legacy path.
    try {
      if (canUseModernTypedHelper(this.client, 'resources')) {
        return await this.client.readResource({ uri }, options);
      }
      return await this.client.request(
        { method: 'resources/read', params: { uri } },
        ReadResourceResultSchema,
        options,
      );
    } catch (error) {
      // In-session carrier: the compatibility fetch already captured the
      // safe metadata for the 200 + non-JSON-RPC POST that produced this
      // parse failure; surface it instead of the SDK's opaque Zod dump.
      throw improveMcpNonJsonRpcError(
        this.serverName,
        error,
        this.serverConfig,
      );
    }
  }

  /**
   * Whether this client publishes into the process-global status map. Clients
   * owned by an agent-scoped registry do not: that map is keyed by bare server
   * name, which an agent definition can shadow.
   */
  private get publishesMcpStatus(): boolean {
    return !this.statusMuted && !this.toolRegistry.mcpStatusIsolated;
  }

  /**
   * Stop, or resume, publishing into the process-global status map. Used by
   * an owner whose client is not in use: what the map says about the server
   * name is for the connections in use to decide.
   */
  muteStatus(muted: boolean): void {
    this.statusMuted = muted;
  }

  /** Observe this client's transport status even when its shared status is muted. */
  onTransportStatusChange(
    listener: (status: MCPServerStatus) => void,
  ): () => void {
    this.transportStatusListener = listener;
    return () => {
      if (this.transportStatusListener === listener) {
        this.transportStatusListener = undefined;
      }
    };
  }

  private updateStatus(status: MCPServerStatus): void {
    this.status = status;
    // Once disconnect has begun, don't propagate further status changes to
    // the global registry. An in-flight `connect()` whose catch block fires
    // after `disableMcpServer` has already removed the entry would otherwise
    // silently resurrect the server and the Footer's MCP health pill would
    // continue to count it as offline.
    if (this.isDisconnecting) return;
    this.transportStatusListener?.(status);
    if (this.publishesMcpStatus) {
      updateMCPServerStatus(this.serverName, status);
    }
  }

  /**
   * Marks a 2026-07-28 connection lost. Recorded in place of any earlier error
   * on it, which the SDK had recovered from.
   */
  private connectionLost(lost: { message: string; error: Error }): void {
    this.lastTransportError = lost.error;
    if (this.publishesMcpStatus) {
      recordMCPServerLastError(this.serverName, lost.message);
    }
    debugLogger.error(
      `MCP ERROR (${this.serverName}): ${redactMcpServerError(this.serverName, lost.message)}`,
    );
    this.updateStatus(MCPServerStatus.DISCONNECTED);
  }

  private keepListenStreamOpen(transport: Transport): void {
    const stream = this.client.autoOpenedSubscription;
    if (!stream) return;
    this.listenKeeper = new McpListenKeeper(
      this.client,
      stream,
      this.serverConfig.timeout,
      {
        isConnected: () =>
          this.status === MCPServerStatus.CONNECTED && !this.isDisconnecting,
        reopened: () => this.toolsListChanged(),
        refused: (error) =>
          debugLogger.warn(
            `MCP server '${this.serverName}' refused to reopen its change stream; its tool changes arrive again after it reconnects: ${redactMcpServerError(this.serverName, getErrorMessage(error))}`,
          ),
        lost: (error) => {
          const message = `Could not reopen the server's change stream: ${getErrorMessage(error)}`;
          this.connectionLost(
            enrichErrorWithStderr(
              new Error(message, { cause: error }),
              transport,
              message,
            ),
          );
        },
      },
    );
  }

  private refreshUnavailableError(
    error: unknown,
  ): McpOAuthRefreshUnavailableError | undefined {
    return this.pooled && this.refreshUnavailable && isAuthError(error)
      ? new McpOAuthRefreshUnavailableError(this.serverName)
      : undefined;
  }

  private async createTransport(): Promise<Transport> {
    this.refreshUnavailable = false;
    return createTransport(
      this.serverName,
      this.serverConfig,
      this.debugMode,
      this.sendSdkMcpMessage,
      this.canMaterializeLazyCwd,
      this.pooled
        ? (kind) => {
            this.refreshUnavailable = kind === 'transient';
          }
        : undefined,
    );
  }
}

/**
 * Track the overall MCP discovery state
 */
let mcpDiscoveryState: MCPDiscoveryState = MCPDiscoveryState.NOT_STARTED;

/**
 * Map to track which MCP servers have been discovered to require OAuth
 */
export const mcpServerRequiresOAuth: Map<string, boolean> = new Map();

const mcpServerOAuthChallenges = new Map<string, string>();
const mcpServerOAuthRequirements = new Set<string>();
const mcpServerOAuthProbeCandidates = new Set<string>();
const mcpServerOAuthProbeInFlight = new Map<string, Promise<boolean>>();
const mcpServerOAuthProbeVersions = new Map<string, number>();
const automaticOAuthInFlight = new Map<string, Promise<boolean>>();
let automaticOAuthQueue: Promise<void> = Promise.resolve();

/**
 * Get the current MCP discovery state
 */
export function getMCPDiscoveryState(): MCPDiscoveryState {
  return mcpDiscoveryState;
}

/**
 * expose a setter so
 * `McpClientManager.discoverAllMcpToolsViaPool` can update the
 * module-global `mcpDiscoveryState`. Pre-fix the pool path only
 * updated the manager-local state, leaving the global at
 * `NOT_STARTED` while pool discovery was running or already
 * complete — `GET /workspace/mcp` and the MCP preflight cell read
 * the global and reported `not_started` for a workspace whose
 * discovery had finished. Per-session managers don't have the
 * concept of "ALL workspace discovery complete" anymore in pool
 * mode, so the pool path becomes the canonical writer when active.
 */
export function setMCPDiscoveryState(state: MCPDiscoveryState): void {
  mcpDiscoveryState = state;
}

/**
 * Extract WWW-Authenticate header from error message string.
 * This is a more robust approach than regex matching.
 *
 * @param errorString The error message string
 * @returns The www-authenticate header value if found, null otherwise
 */
function extractWWWAuthenticateHeader(errorString: string): string | null {
  // Try multiple patterns to extract the header
  const patterns = [
    /www-authenticate:\s*([^\n\r]+)/i,
    /WWW-Authenticate:\s*([^\n\r]+)/i,
    /"www-authenticate":\s*"([^"]+)"/i,
    /'www-authenticate':\s*'([^']+)'/i,
  ];

  for (const pattern of patterns) {
    const match = errorString.match(pattern);
    if (match) {
      return match[1].trim();
    }
  }

  return null;
}

function oauthRecoveryKey(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): string {
  return `${mcpServerName}\0${mcpServerConfig.httpUrl ?? mcpServerConfig.url ?? ''}`;
}

function supportsMcpOAuth(mcpServerConfig: MCPServerConfig): boolean {
  return (
    !mcpServerConfig.authProviderType ||
    mcpServerConfig.authProviderType === AuthProviderType.DYNAMIC_DISCOVERY
  );
}

function getMcpOAuthChallengeFromError(error: unknown): {
  confirmed401: boolean;
  wwwAuthenticate: string;
} {
  const errorString = getErrorMessage(error);
  return {
    confirmed401:
      getErrorStatus(error) === 401 || /(^|\D)401(\D|$)/.test(errorString),
    wwwAuthenticate: extractWWWAuthenticateHeader(errorString) ?? '',
  };
}

function setMcpOAuthRequirement(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  wwwAuthenticate: string,
): void {
  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  mcpServerOAuthProbeCandidates.delete(key);
  mcpServerOAuthRequirements.add(key);
  mcpServerOAuthChallenges.set(
    key,
    wwwAuthenticate || mcpServerOAuthChallenges.get(key) || '',
  );
  mcpServerRequiresOAuth.set(mcpServerName, true);
}

function clearMcpOAuthRequirement(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): void {
  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  mcpServerOAuthProbeVersions.set(
    key,
    (mcpServerOAuthProbeVersions.get(key) ?? 0) + 1,
  );
  mcpServerOAuthProbeCandidates.delete(key);
  mcpServerOAuthRequirements.delete(key);
  mcpServerOAuthChallenges.delete(key);
  const serverPrefix = `${mcpServerName}\0`;
  if (
    ![...mcpServerOAuthRequirements].some((candidate) =>
      candidate.startsWith(serverPrefix),
    )
  ) {
    mcpServerRequiresOAuth.delete(mcpServerName);
  }
}

export async function probeMcpServerForOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  error?: unknown,
): Promise<boolean> {
  if (
    !hasNetworkTransport(mcpServerConfig) ||
    !supportsMcpOAuth(mcpServerConfig)
  ) {
    return false;
  }

  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  if (error !== undefined) {
    const challenge = getMcpOAuthChallengeFromError(error);
    if (challenge.confirmed401) {
      setMcpOAuthRequirement(
        mcpServerName,
        mcpServerConfig,
        challenge.wwwAuthenticate,
      );
      return true;
    }
  } else if (
    !mcpServerOAuthProbeCandidates.has(key) &&
    !mcpServerOAuthRequirements.has(key)
  ) {
    return false;
  }

  if (mcpServerOAuthRequirements.has(key)) {
    return true;
  }

  const existingProbe = mcpServerOAuthProbeInFlight.get(key);
  if (existingProbe) {
    return existingProbe;
  }
  const probeVersion = mcpServerOAuthProbeVersions.get(key) ?? 0;

  const probe = (async () => {
    try {
      const response = await fetch(
        mcpServerConfig.httpUrl || mcpServerConfig.url!,
        {
          method: 'HEAD',
          headers: {
            ...mcpServerConfig.headers,
            Accept: mcpServerConfig.httpUrl
              ? 'application/json'
              : 'text/event-stream',
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(5000),
        },
      );
      if (response.status === 401) {
        if ((mcpServerOAuthProbeVersions.get(key) ?? 0) !== probeVersion) {
          return false;
        }
        setMcpOAuthRequirement(
          mcpServerName,
          mcpServerConfig,
          response.headers.get('www-authenticate') ?? '',
        );
        return true;
      }
    } catch (fetchError) {
      debugLogger.debug(
        `Failed to probe MCP server for OAuth challenge: ${redactMcpServerError(mcpServerName, getErrorMessage(fetchError))}`,
      );
    }

    mcpServerOAuthProbeCandidates.delete(key);
    return false;
  })().finally(() => {
    mcpServerOAuthProbeInFlight.delete(key);
  });
  mcpServerOAuthProbeInFlight.set(key, probe);
  return probe;
}

/**
 * Handle automatic OAuth discovery and authentication for a server.
 *
 * @param mcpServerName The name of the MCP server
 * @param mcpServerConfig The MCP server configuration
 * @param wwwAuthenticate The www-authenticate header value
 * @returns True if OAuth was successfully configured and authenticated, false otherwise
 */
async function handleAutomaticOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  wwwAuthenticate: string,
): Promise<boolean> {
  try {
    debugLogger.info(`'${mcpServerName}' requires OAuth authentication`);

    // Always try to parse the resource metadata URI from the www-authenticate header
    let oauthConfig;
    const resourceMetadataUri =
      OAuthUtils.parseWWWAuthenticateHeader(wwwAuthenticate);
    if (resourceMetadataUri) {
      oauthConfig = await retryWithBackoff(
        () => OAuthUtils.discoverOAuthConfig(resourceMetadataUri),
        `${mcpServerName}/oauth-discovery`,
        {
          maxRetries: 1,
          redactErrorMessage: (message) =>
            redactMcpServerError(mcpServerName, message),
        },
      );
    } else if (hasNetworkTransport(mcpServerConfig)) {
      // Fallback: try to discover OAuth config from the base URL
      const serverUrl = new URL(
        mcpServerConfig.httpUrl || mcpServerConfig.url!,
      );
      const baseUrl = `${serverUrl.protocol}//${serverUrl.host}`;
      oauthConfig = await retryWithBackoff(
        () => OAuthUtils.discoverOAuthConfig(baseUrl),
        `${mcpServerName}/oauth-discovery`,
        {
          maxRetries: 1,
          redactErrorMessage: (message) =>
            redactMcpServerError(mcpServerName, message),
        },
      );
    }

    if (!oauthConfig) {
      debugLogger.error(
        `Could not configure OAuth for server '${mcpServerName}'. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      return false;
    }

    // OAuth configuration discovered - proceed with authentication

    // Create OAuth configuration for authentication
    const oauthAuthConfig = {
      enabled: true,
      authorizationUrl: oauthConfig.authorizationUrl,
      tokenUrl: oauthConfig.tokenUrl,
      scopes: oauthConfig.scopes || [],
    };

    // Perform OAuth authentication
    // Pass the server URL for proper discovery
    const serverUrl = mcpServerConfig.httpUrl || mcpServerConfig.url;
    debugLogger.info(
      `Starting OAuth authentication for server '${mcpServerName}'...`,
    );
    const authProvider = new MCPOAuthProvider(new MCPOAuthTokenStorage());
    await authProvider.authenticate(mcpServerName, oauthAuthConfig, serverUrl);

    debugLogger.info(
      `OAuth authentication successful for server '${mcpServerName}'`,
    );
    return true;
  } catch (error) {
    debugLogger.error(
      `Failed to handle automatic OAuth for server '${mcpServerName}': ${redactMcpServerError(mcpServerName, getErrorMessage(error))}`,
    );
    return false;
  }
}

async function withAutomaticOAuthTimeout(
  recovery: Promise<boolean>,
  mcpServerName: string,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => {
      debugLogger.error(
        `Timed out handling automatic OAuth for server '${mcpServerName}'. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      resolve(false);
    }, AUTOMATIC_MCP_OAUTH_TIMEOUT_MS);
  });

  try {
    return await Promise.race([recovery, timedOut]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export async function attemptAutomaticMcpOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  allowBrowserLaunch: boolean,
): Promise<boolean> {
  if (
    !allowBrowserLaunch ||
    !supportsMcpOAuth(mcpServerConfig) ||
    (!mcpServerConfig.httpUrl && !mcpServerConfig.oauth?.enabled)
  ) {
    return false;
  }

  const key = oauthRecoveryKey(mcpServerName, mcpServerConfig);
  if (!mcpServerOAuthRequirements.has(key)) {
    return false;
  }
  const existing = automaticOAuthInFlight.get(key);
  if (existing) {
    return existing;
  }

  const recovery = automaticOAuthQueue
    .then(() =>
      withAutomaticOAuthTimeout(
        handleAutomaticOAuth(
          mcpServerName,
          mcpServerConfig,
          mcpServerOAuthChallenges.get(key) ?? '',
        ),
        mcpServerName,
      ),
    )
    .finally(() => {
      automaticOAuthInFlight.delete(key);
    });
  automaticOAuthInFlight.set(key, recovery);
  automaticOAuthQueue = recovery.then(
    () => undefined,
    () => undefined,
  );
  return recovery;
}

function stripAuthorizationHeader(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) {
    return undefined;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== 'authorization') {
      filtered[key] = value;
    }
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

function createSilentOAuthProvider(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  oauthConfig?: MCPOAuthConfig,
  tokenStorage?: MCPOAuthTokenStorage,
  oauthProvider?: MCPOAuthProvider,
): SilentMcpOAuthClientProvider {
  return new SilentMcpOAuthClientProvider({
    serverName: mcpServerName,
    mcpServerConfig,
    oauthConfig,
    tokenStorage,
    oauthProvider,
    onAuthRequired: (wwwAuthenticate) => {
      setMcpOAuthRequirement(mcpServerName, mcpServerConfig, wwwAuthenticate);
    },
    onAuthRecovered: () => {
      clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
    },
  });
}

/**
 * Create a transport with runtime OAuth silent token refresh.
 */
async function createTransportWithOAuth(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  oauthConfig?: MCPOAuthConfig,
  tokenStorage?: MCPOAuthTokenStorage,
  oauthProvider?: MCPOAuthProvider,
): Promise<StreamableHTTPClientTransport | SSEClientTransport | null> {
  try {
    const silentAuthProvider = createSilentOAuthProvider(
      mcpServerName,
      mcpServerConfig,
      oauthConfig,
      tokenStorage,
      oauthProvider,
    );
    const customHeaders = stripAuthorizationHeader(mcpServerConfig.headers);

    if (mcpServerConfig.httpUrl) {
      const oauthTransportOptions: StreamableHTTPClientTransportOptions = {
        fetch: createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig),
        authProvider: silentAuthProvider,
      };
      if (customHeaders || mcpServerConfig.agentPluginV1 === true) {
        oauthTransportOptions.requestInit = {
          ...(customHeaders ? { headers: customHeaders } : {}),
          ...(mcpServerConfig.agentPluginV1 === true
            ? { redirect: 'manual' as const }
            : {}),
        };
      }

      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        oauthTransportOptions,
      );
    }

    if (mcpServerConfig.url) {
      const sseOptions: SSEClientTransportOptions = {
        authProvider: silentAuthProvider,
      };
      if (customHeaders) {
        sseOptions.requestInit = { headers: customHeaders };
      }
      return new SSEClientTransport(new URL(mcpServerConfig.url), sseOptions);
    }

    return null;
  } catch (error) {
    debugLogger.error(
      `Failed to create OAuth transport for server '${mcpServerName}': ${redactMcpServerError(mcpServerName, getErrorMessage(error))}`,
    );
    return null;
  }
}

/**
 * Discovers tools from all configured MCP servers and registers them with the tool registry.
 * It orchestrates the connection and discovery process for each server defined in the
 * configuration, as well as any server specified via a command-line argument.
 *
 * @param mcpServers A record of named MCP server configurations.
 * @param mcpServerCommand An optional command string for a dynamically specified MCP server.
 * @param toolRegistry The central registry where discovered tools will be registered.
 * @returns A promise that resolves when the discovery process has been attempted for all servers.
 */

export async function discoverMcpTools(
  mcpServers: Record<string, MCPServerConfig>,
  mcpServerCommand: string | undefined,
  toolRegistry: ToolRegistry,
  promptRegistry: PromptRegistry,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  cliConfig: Config,
): Promise<void> {
  mcpDiscoveryState = MCPDiscoveryState.IN_PROGRESS;
  try {
    // Expand approved project configs BEFORE populateMcpServerCommand stamps a
    // default cwd, so a literal ${...} inside the workspace targetDir is never
    // expanded into the child's cwd (mirrors McpClientManager.getEffectiveMcpServers).
    // Gate on trust/approval/disabled exactly as the manager does; the stamped
    // cwd is added after expansion and is therefore never re-expanded.
    if (cliConfig.isTrustedFolder?.() !== false) {
      let changed = false;
      const entries: Array<[string, MCPServerConfig]> = [];
      for (const [name, cfg] of Object.entries(mcpServers)) {
        if (
          cfg.scope === 'project' &&
          !cliConfig.isMcpServerPendingApproval?.(name) &&
          !cliConfig.isMcpServerDisabled?.(name)
        ) {
          const expanded = resolveProjectMcpServerEnvVars(cfg);
          if (expanded !== cfg) {
            changed = true;
            setMCPServerExpandedSecrets(
              name,
              collectExpandedMcpSecretValues(cfg, expanded),
            );
          }
          entries.push([name, expanded]);
        } else {
          entries.push([name, cfg]);
        }
      }
      if (changed) mcpServers = Object.fromEntries(entries);
    }

    mcpServers = populateMcpServerCommand(
      mcpServers,
      mcpServerCommand,
      cliConfig.getTargetDir(),
    );

    const discoveryPromises = Object.entries(mcpServers).map(
      ([mcpServerName, mcpServerConfig]) =>
        connectAndDiscover(
          mcpServerName,
          mcpServerConfig,
          toolRegistry,
          promptRegistry,
          debugMode,
          workspaceContext,
          cliConfig,
        ),
    );
    await Promise.all(discoveryPromises);
  } finally {
    mcpDiscoveryState = MCPDiscoveryState.COMPLETED;
  }
}

/** Visible for Testing */
export function populateMcpServerCommand(
  mcpServers: Record<string, MCPServerConfig>,
  mcpServerCommand: string | undefined,
  cwd?: string,
): Record<string, MCPServerConfig> {
  let result = mcpServers;
  if (mcpServerCommand) {
    const cmd = mcpServerCommand;
    const args = parse(cmd, process.env) as string[];
    if (args.some((arg) => typeof arg !== 'string')) {
      throw new Error('failed to parse mcpServerCommand: ' + cmd);
    }
    result = {
      ...result,
      [MCP_SERVER_COMMAND_NAME]: {
        command: args[0],
        args: args.slice(1),
        cwd,
      },
    };
  }
  if (cwd === undefined) return result;
  // Stamp the session cwd onto implicit stdio servers so a worktree
  // relocation rebinds them (cwd is part of the pool fingerprint). The
  // predicate mirrors mcpTransportOf's order — tcp before command — so a
  // config carrying both stays a websocket server and is not stamped.
  return Object.fromEntries(
    Object.entries(result).map(([name, server]) => [
      name,
      server.command !== undefined &&
      server.httpUrl === undefined &&
      server.url === undefined &&
      server.tcp === undefined &&
      server.type !== 'sdk' &&
      server.cwd === undefined
        ? { ...server, cwd }
        : server,
    ]),
  );
}

/**
 * Connects to an MCP server and discovers available tools, registering them with the tool registry.
 * This function handles the complete lifecycle of connecting to a server, discovering tools,
 * and cleaning up resources if no tools are found.
 *
 * @param mcpServerName The name identifier for this MCP server
 * @param mcpServerConfig Configuration object containing connection details
 * @param toolRegistry The registry to register discovered tools with
 * @param sendSdkMcpMessage Optional callback for SDK MCP servers to route messages via control plane.
 * @returns Promise that resolves when discovery is complete
 */
/**
 * R2-7: the discovery catch must improve the failure BEFORE it drops its
 * captures — the capture the improvement reads lives in the same store the
 * clear wipes. Exported as one unit so the ordering itself is pinned by test.
 */
export function improveDiscoverFailure<T>(
  serverName: string,
  error: T,
  serverConfig?: MCPServerConfig,
): T | Error {
  const surfacedError = improveMcpNonJsonRpcError(
    serverName,
    error,
    serverConfig,
  );
  clearNonJsonRpcCaptures(serverName);
  return surfacedError;
}

export async function connectAndDiscover(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  toolRegistry: ToolRegistry,
  promptRegistry: PromptRegistry,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  cliConfig: Config,
  sendSdkMcpMessage?: SendSdkMcpMessage,
): Promise<void> {
  if (cliConfig.isMcpServerPendingApproval?.(mcpServerName)) {
    debugLogger.debug(`Skipping MCP server pending approval: ${mcpServerName}`);
    return;
  }

  // Expansion happens in discoverMcpTools BEFORE populateMcpServerCommand stamps
  // a default cwd, so a literal ${...} inside the workspace targetDir is never
  // expanded into the child's cwd. This function receives the already-expanded
  // config and passes it to EVERY downstream consumer (connect, discovery, OAuth
  // set/clear): oauthRecoveryKey is derived from httpUrl/url, so mixing raw and
  // expanded configs across set/clear would silently fail to clear the OAuth
  // marker.
  const effectiveServerConfig = mcpServerConfig;

  updateMCPServerStatus(mcpServerName, MCPServerStatus.CONNECTING);

  let mcpClient: Client | undefined;
  // Held for the failure path: a crashed child makes the SDK drop its own
  // transport reference, so reading it from the client after the fact loses
  // the stderr ring that explains the crash.
  let connectedTransport: Transport | undefined;
  let onErrorRecordedCause = false;
  try {
    mcpClient = await connectToMcpServer(
      mcpServerName,
      effectiveServerConfig,
      debugMode,
      workspaceContext,
      sendSdkMcpMessage,
      (cwd) => isLazyMaterializationPathTrusted(cliConfig, cwd),
    );
    connectedTransport = mcpClient.transport;

    mcpClient.onerror = (error) => {
      // Match the pooled client path above: a legacy transport may surface an
      // optional method's JSON-RPC -32601 as an error callback, even though
      // discovery correctly treats it as "method not found".
      if (isBenignMcpMethodNotFound(error)) {
        return;
      }
      const surfacedError = improveMcpNonJsonRpcError(
        mcpServerName,
        error,
        mcpServerConfig,
      );
      const baseMessage =
        surfacedError === error
          ? getErrorMessage(error)
          : surfacedError instanceof Error
            ? surfacedError.message
            : getErrorMessage(surfacedError);
      const message = enrichErrorWithStderr(
        surfacedError,
        connectedTransport,
        baseMessage,
      ).message;
      recordMCPServerLastError(mcpServerName, message);
      onErrorRecordedCause = true;
      debugLogger.error(
        `MCP ERROR (${mcpServerName}):`,
        redactMcpServerError(mcpServerName, message),
      );
      updateMCPServerStatus(mcpServerName, MCPServerStatus.DISCONNECTED);
    };

    // Attempt to discover prompts, resources, and tools
    const prompts = await discoverPrompts(
      mcpServerName,
      mcpClient,
      promptRegistry,
    );
    const resources = await discoverResources(
      mcpServerName,
      mcpClient,
      cliConfig.getResourceRegistry(),
    );
    const toolDiscovery = await discoverToolsWithMetadata(
      mcpServerName,
      effectiveServerConfig,
      mcpClient,
      cliConfig,
    );
    const tools = applyListingAppResourceUi(toolDiscovery.tools, resources);

    // If we found no prompts, resources, or tools, it's a failed discovery
    if (
      prompts.length === 0 &&
      resources.length === 0 &&
      tools.length === 0 &&
      !toolDiscovery.hadVisibilityFilteredTools
    ) {
      throw new Error(DISCOVERY_EMPTY_SENTINEL);
    }

    // If we found anything, the server is connected
    updateMCPServerStatus(mcpServerName, MCPServerStatus.CONNECTED);
    // A successful connect proves authentication works now — clear the sticky
    // 401 marker so later unrelated outages aren't mislabeled as auth failures.
    clearMcpOAuthRequirement(mcpServerName, effectiveServerConfig);

    // Register any discovered tools
    for (const tool of tools) {
      toolRegistry.registerTool(tool);
    }
  } catch (error) {
    if (mcpClient) {
      mcpClient.close();
    }
    // R2-7: improve before the clear (see improveDiscoverFailure); this
    // discovery path has no McpClient instance to disconnect, so the failed
    // attempt's captures are dropped here so they cannot outlive the
    // connection.
    const surfacedError = improveDiscoverFailure(
      mcpServerName,
      error,
      mcpServerConfig,
    );
    // `onerror` may already have recorded a stderr-bearing cause for a
    // mid-discovery crash; this catch must not flatten it back to the bare
    // SDK message, and the empty-discovery summary must not replace it either.
    // `connectToMcpServer` already appended the stderr block to its bounded
    // message; re-capping through `getErrorMessage` would cut the tail back
    // off, so use the raw message for that connect-thrown site only.
    const baseMessage =
      mcpClient === undefined && surfacedError instanceof Error
        ? surfacedError.message
        : getErrorMessage(surfacedError);
    const message = enrichErrorWithStderr(
      surfacedError,
      connectedTransport,
      baseMessage,
    ).message;
    const keepsOnErrorCause =
      getErrorMessage(error) === DISCOVERY_EMPTY_SENTINEL &&
      onErrorRecordedCause;
    if (!keepsOnErrorCause) {
      recordMCPServerLastError(mcpServerName, message);
    }
    debugLogger.error(
      `Error connecting to MCP server '${mcpServerName}': ${redactMcpServerError(mcpServerName, message)}`,
    );
    updateMCPServerStatus(mcpServerName, MCPServerStatus.DISCONNECTED);
  }
}

/**
 * Applies resource listing UI metadata (`_meta.ui`) to matching discovered tools.
 * @param tools Discovered tools.
 * @param resources Resources whose `_meta.ui` decorates matching tools.
 * @returns The updated tool list.
 */
function applyListingAppResourceUi(
  tools: DiscoveredMCPTool[],
  resources: readonly DiscoveredMCPResource[],
): DiscoveredMCPTool[] {
  if (tools.length === 0 || resources.length === 0) return tools;
  const uiByUri = new Map<string, Record<string, unknown>>();
  for (const resource of resources) {
    const meta = resource._meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
    const ui = meta['ui'];
    if (!ui || typeof ui !== 'object' || Array.isArray(ui)) continue;
    uiByUri.set(resource.uri, ui as Record<string, unknown>);
  }
  if (uiByUri.size === 0) return tools;
  return tools.map((tool) => {
    const listingUi = tool.appResourceUri
      ? uiByUri.get(tool.appResourceUri)
      : undefined;
    return listingUi ? tool.withAppResourceUi(listingUi) : tool;
  });
}

export async function discoverTools(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  mcpClient: Client,
  cliConfig: Config,
  opts?: { applyConfigFilters?: boolean },
): Promise<DiscoveredMCPTool[]> {
  return (
    await discoverToolsWithMetadata(
      mcpServerName,
      mcpServerConfig,
      mcpClient,
      cliConfig,
      opts,
    )
  ).tools;
}

type ToolDiscoveryResult = {
  tools: DiscoveredMCPTool[];
  hadVisibilityFilteredTools: boolean;
};

async function discoverToolsWithMetadata(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  mcpClient: Client,
  cliConfig: Config,
  // `relist`, after the server reported a change: skip the SDK's cached
  // listing, and report a failed listing instead of returning no tools.
  opts?: {
    applyConfigFilters?: boolean;
    relist?: boolean;
    onFailure?: ListPagesOptions['onFailure'];
  },
): Promise<ToolDiscoveryResult> {
  let receivedToolPage = false;
  try {
    const { mcpToTool } = await import('@google/genai');
    const listedTools: Array<
      Awaited<ReturnType<Client['listTools']>>['tools'][number]
    > = [];
    let collidedToolNames: string[] = [];
    let didListTools = false;
    // Clients without getProtocolEra (tests and the genai adapter) keep the
    // typed helper. Modern sessions use it only when `tools` is declared;
    // otherwise the v2 helper returns [] without a wire request.
    const requestTools = async (params?: { cursor?: string }) =>
      typeof mcpClient.getProtocolEra !== 'function' ||
      canUseModernTypedHelper(mcpClient, 'tools')
        ? await (opts?.relist
            ? mcpClient.listTools(params, { cacheMode: 'refresh' })
            : mcpClient.listTools(params))
        : await mcpClient.request(
            { method: 'tools/list', params: params ?? {} },
            ListToolsResultSchema,
          );
    // Walk the whole cursor chain inside one call: the duplicate counts have to
    // span every page, and a retry (which restarts at the first page) must
    // start from empty bookkeeping. @google/genai is then handed a single
    // terminal page — its pager terminates by counting yielded tools, so a page
    // filtered down to nothing would leave it issuing tools/list forever when a
    // server repeats a cursor.
    const listTools = async () => {
      const tools: typeof listedTools = [];
      const declarationCounts = new Map<string, number>();
      const seenCursors = new Set<string>();
      let pages = 0;
      let cursor: string | undefined;
      do {
        if (pages >= MCP_MAX_TOOL_LIST_PAGES) {
          // A server that mints a fresh cursor per call never repeats one and
          // never terminates the chain, so bound the walk itself.
          debugLogger.warn(
            `MCP server '${mcpServerName}' stopped paginating tools/list ` +
              `after ${MCP_MAX_TOOL_LIST_PAGES} pages.`,
          );
          break;
        }
        pages++;
        const result = await requestTools(
          cursor === undefined ? undefined : { cursor },
        );
        receivedToolPage = true;
        for (const tool of result.tools) {
          tools.push(tool);
          declarationCounts.set(
            tool.name,
            (declarationCounts.get(tool.name) ?? 0) + 1,
          );
        }
        const next = result.nextCursor;
        // @google/genai's pager treats a falsy cursor as the end of the chain,
        // so `''` is terminal here too — otherwise the last page is fetched
        // twice and every tool on it is counted as a duplicate.
        if (!next) break;
        // A server that ignores the cursor would otherwise loop here forever.
        if (seenCursors.has(next)) {
          debugLogger.warn(
            `MCP server '${mcpServerName}' repeated cursor '${next}' while ` +
              `listing tools; stopping after ${tools.length} declarations.`,
          );
          break;
        }
        seenCursors.add(next);
        cursor = next;
      } while (cursor !== undefined);
      didListTools = true;
      listedTools.length = 0;
      listedTools.push(...tools);
      collidedToolNames = [...declarationCounts]
        .filter(([, count]) => count > 1)
        .map(
          ([name, count]) => `'${name}' (${count} conflicting declarations)`,
        );
      // A duplicated name has no single command behind `tools/call`, so no
      // declaration of it can be advertised safely: drop the whole group
      // rather than electing an arbitrary one (#15741).
      return {
        tools: tools.filter((tool) => declarationCounts.get(tool.name) === 1),
        nextCursor: undefined,
      };
    };
    // @google/genai still types this structural adapter against SDK v1. Its
    // discovery path only calls listTools(); execution stays on the v2 client.
    // Legacy listTools must remain lenient because some servers implement
    // tools/list without declaring the tools capability during initialization.
    const discoveryClient = { listTools } as unknown as GenAiMcpClient;
    const mcpCallableTool = mcpToTool(discoveryClient, {
      timeout: mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
    });
    const tool = await retryWithBackoff(
      () => mcpCallableTool.tool(),
      `${mcpServerName}/tools/list`,
      {
        redactErrorMessage: (message) =>
          redactMcpServerError(mcpServerName, message),
      },
    );

    if (!Array.isArray(tool.functionDeclarations)) {
      // This is a valid case for a prompt-only server
      return { tools: [], hadVisibilityFilteredTools: false };
    }

    if (collidedToolNames.length > 0) {
      debugLogger.warn(
        `MCP server '${mcpServerName}' returned duplicate tool names ` +
          `${collidedToolNames.join(', ')}. Skipping every declaration of ` +
          `each duplicated name.`,
      );
    }

    // Fetch raw tool list from MCP client to get annotations (readOnlyHint, etc.)
    // that are not preserved by mcpToTool's functionDeclarations conversion.
    const annotationsMap = new Map<string, McpToolAnnotations>();
    const appResourceUriMap = new Map<string, string>();
    try {
      if (!didListTools) await listTools();
      for (const mcpTool of listedTools) {
        if (mcpTool.annotations) {
          annotationsMap.set(mcpTool.name, mcpTool.annotations);
        }
        const resourceUri = getMcpAppResourceUri(mcpTool);
        if (resourceUri) appResourceUriMap.set(mcpTool.name, resourceUri);
      }
    } catch {
      // If listTools fails, proceed without annotations — non-critical
      debugLogger.error(
        `Failed to fetch tool annotations from MCP server '${mcpServerName}'`,
      );
    }

    const mcpTimeout = mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC;
    const applyConfigFilters = opts?.applyConfigFilters ?? true;
    const discoveredTools: DiscoveredMCPTool[] = [];
    let hadVisibilityFilteredTools = false;
    for (const funcDecl of tool.functionDeclarations) {
      try {
        if (!funcDecl.name) {
          // emit the
          // malformed-funcDecl warning inline rather than calling
          // `isEnabled` solely for its side effect. Pre-fix
          // `isEnabled(funcDecl, ...)` was invoked just to trigger
          // the warn log inside it (return value ignored), which
          // misuses isEnabled as a logging helper. The warning text
          // is the same as the one in isEnabled (line 1618-1620);
          // keeping it here keeps the call site readable and lets
          // isEnabled stay a pure predicate.
          debugLogger.warn(
            `Discovered a function declaration without a name from MCP server '${mcpServerName}'. Skipping.`,
          );
          continue;
        }

        if (
          applyConfigFilters &&
          !isEnabled(funcDecl, mcpServerName, mcpServerConfig)
        ) {
          continue;
        }

        const listed = listedTools.find(
          (mcpTool) => mcpTool.name === funcDecl.name,
        );
        const appVisibility = listed ? getMcpAppVisibility(listed) : undefined;
        if (listed && !isMcpToolVisibleToModel(listed)) {
          hadVisibilityFilteredTools = true;
          if (!appVisibility?.includes('app')) continue;
        }

        discoveredTools.push(
          new DiscoveredMCPTool(
            mcpCallableTool,
            mcpServerName,
            funcDecl.name!,
            funcDecl.description ?? '',
            funcDecl.parametersJsonSchema ?? { type: 'object', properties: {} },
            applyConfigFilters ? mcpServerConfig.trust : undefined,
            undefined,
            cliConfig,
            mcpClient, // raw MCP Client for direct callTool with progress
            mcpTimeout,
            cliConfig?.getMcpToolIdleTimeoutMs?.(),
            annotationsMap.get(funcDecl.name!),
            mcpServerConfig.alwaysLoadTools === true,
            invocationContextClients.has(mcpClient),
            appResourceUriMap.get(funcDecl.name!),
            undefined,
            {
              appResourceMaxBytes: mcpServerConfig.appResourceMaxBytes,
              appResourceTimeoutMs: mcpServerConfig.appResourceTimeoutMs,
              // Raw, not defaulted: lets App warnings tell a written
              // `timeout` from `MCP_DEFAULT_TIMEOUT_MSEC`.
              timeout: mcpServerConfig.timeout,
              extensionName: mcpServerConfig.extensionName,
              scope: mcpServerConfig.scope,
            },
            appVisibility,
            listed?.outputSchema,
          ),
        );
      } catch (error) {
        debugLogger.error(
          `Error discovering tool: '${
            funcDecl.name
          }' from MCP server '${mcpServerName}': ${redactMcpServerError(mcpServerName, (error as Error).message)}`,
        );
      }
    }
    // A server whose every declaration collided is not an empty server: the
    // caller must not report it as "found nothing" and mark it DISCONNECTED,
    // since the warning above already named the colliding tools.
    return {
      tools: discoveredTools,
      hadVisibilityFilteredTools:
        hadVisibilityFilteredTools || collidedToolNames.length > 0,
    };
  } catch (error) {
    if (opts?.relist) throw error;
    if (
      !isMethodNotFound(error) ||
      receivedToolPage ||
      canUseModernTypedHelper(mcpClient, 'tools')
    ) {
      opts?.onFailure?.(error);
      debugLogger.error(
        `Error discovering tools from ${mcpServerName}: ${redactMcpServerError(
          mcpServerName,
          getErrorMessage(error),
        )}`,
      );
    }
    return { tools: [], hadVisibilityFilteredTools: false };
  }
}

/**
 * True when an MCP request failed because the method is not implemented.
 * JSON-RPC guarantees the numeric code (`-32601`), so that is the primary,
 * precise check. The message fallback (for transports that drop the code)
 * keeps the original case-sensitive exact substring `'Method not found'` —
 * deliberately NOT a broad `/method not found/i`, which would also swallow
 * unrelated errors like "Error in method not found handler: ...". Transport
 * wrappers use the stricter JSON-RPC body/status predicate below; a wrapper
 * that fails that gate is not treated as a method-not-found message.
 */
function isMethodNotFound(error: unknown): boolean {
  // Use the same JSON-RPC body predicate as the status callback. This keeps
  // transport-wrapped -32601 responses quiet even when their message wording
  // is not the literal "Method not found".
  if (isBenignMcpMethodNotFound(error)) return true;
  // A recognized transport error that fails the body/status gate must not
  // fall through to the message substring, which could hide a 401 or 503.
  if (isLegacyMcpTransportError(error)) return false;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'number') return code === -32601;
  return error instanceof Error && error.message.includes('Method not found');
}

const LEGACY_MCP_SSE_ERROR_PATTERN =
  /^Error POSTing to endpoint(?: \(HTTP (\d{3})\))?:\s*([\s\S]*)$/u;

function isLegacyMcpTransportError(error: unknown): boolean {
  return (
    error instanceof SdkHttpError ||
    (error instanceof Error && LEGACY_MCP_SSE_ERROR_PATTERN.test(error.message))
  );
}

const LEGACY_MCP_METHOD_NOT_FOUND_STATUSES = new Set([400, 404, 405, 422, 501]);

/**
 * Legacy HTTP transports may surface JSON-RPC method-not-found as a structured
 * HTTP error or as a plain error message containing `(HTTP nnn): {body}`.
 * Only allow HTTP 400, 404, 405, 422, or 501 with a valid JSON-RPC body;
 * 401, 403, missing/other statuses, and unrelated transport errors must still
 * retire the connection.
 */
function isBenignMcpMethodNotFound(error: unknown): boolean {
  if (!isLegacyMcpTransportError(error)) return false;

  const sdkHttpError = error instanceof SdkHttpError ? error : undefined;
  const legacySseResponse =
    error instanceof Error
      ? error.message.match(LEGACY_MCP_SSE_ERROR_PATTERN)
      : undefined;
  const embeddedStatus = legacySseResponse?.[1];
  const sdkHttpStatus = sdkHttpError?.data?.['status'];
  const sdkHttpResponseText = sdkHttpError?.data?.['text'];
  const responseText =
    typeof sdkHttpResponseText === 'string'
      ? sdkHttpResponseText
      : legacySseResponse?.[2];
  // Prefer transport-owned structured status. Older SSE transports expose
  // only a plain SDK-generated `Error POSTing ... (HTTP nnn): <body>` message;
  // parse status only from that prefix, never from the peer-controlled body.
  const status =
    typeof sdkHttpStatus === 'number'
      ? sdkHttpStatus
      : embeddedStatus === undefined
        ? undefined
        : Number(embeddedStatus);
  // Legacy servers and gateways use more than HTTP 400 for this JSON-RPC
  // response. Keep the accepted mappings explicit so authentication errors
  // and unrelated server failures still retire the connection.
  if (
    status === undefined ||
    !LEGACY_MCP_METHOD_NOT_FOUND_STATUSES.has(status)
  ) {
    return false;
  }
  if (responseText === undefined) return false;

  const jsonStart = responseText.indexOf('{');
  if (jsonStart === -1) return false;
  try {
    const payload = JSON.parse(responseText.slice(jsonStart)) as {
      jsonrpc?: unknown;
      error?: { code?: unknown };
    };
    return payload.jsonrpc === '2.0' && payload.error?.code === -32601;
  } catch {
    return false;
  }
}

/**
 * v2 typed list/read helpers return empty (or skip the call) when the
 * server omitted that capability. Use them only when the capability is
 * declared; otherwise fall back to a raw request so under-declared
 * servers stay visible.
 */
function canUseModernTypedHelper(
  mcpClient: Client,
  capability: 'prompts' | 'resources' | 'tools',
): boolean {
  return (
    mcpClient.getProtocolEra?.() === 'modern' &&
    Boolean(mcpClient.getServerCapabilities?.()?.[capability])
  );
}

/** Options for the paged `prompts/list` / `resources/list` walk. */
export interface ListPagesOptions {
  /**
   * Epoch ms by which every page after the first must finish, retries
   * included; the pages already listed are returned. The first page is
   * always requested.
   */
  deadline?: number;
  /**
   * Called when the listing fails, with the error, or when it stops before
   * the last page.
   */
  onFailure?: (error?: unknown) => void;
}

/**
 * A caller that runs discovery under `discoveryTimeoutFor(cfg)` passes when
 * its timer started; a timeout there drops the whole server, tools included.
 * Later prompt/resource pages must then finish by 80% of that budget, so
 * registration still fits; a partial list is better than a disconnected
 * server. Without a timer there is no deadline, only the page cap. Applies
 * to the raw-request walk; modern sessions with the capability declared use
 * the SDK's typed helper, which this does not bound.
 */
export function discoveryPageOptions(
  cfg: MCPServerConfig,
  timerStartedAt: number | undefined,
): ListPagesOptions {
  if (timerStartedAt === undefined) return {};
  // Whole milliseconds: `AbortSignal.timeout` rejects fractional delays.
  return {
    deadline: timerStartedAt + Math.floor(discoveryTimeoutFor(cfg) * 0.8),
  };
}

/**
 * Walks a `prompts/list` or `resources/list` cursor chain. The v2 typed
 * helpers already aggregate pages, but the raw-request path used by legacy
 * (2025-era) sessions, and by modern sessions without the capability, would
 * otherwise return only the first page.
 */
async function collectPages<T>(
  mcpServerName: string,
  method: 'prompts/list' | 'resources/list',
  fetchPage: (
    cursor: string | undefined,
    signal?: AbortSignal,
  ) => Promise<{ items: T[]; nextCursor?: string }>,
  keyOf: (item: T) => string,
  { deadline, onFailure }: ListPagesOptions = {},
): Promise<T[]> {
  const items: T[] = [];
  const seenKeys = new Set<string>();
  const seenCursors = new Set<string>();
  const stop = (reason: string, error?: unknown) => {
    onFailure?.(error);
    debugLogger.warn(
      `MCP server '${mcpServerName}' ${reason} in ${method}; ` +
        `stopping after ${items.length} entries.`,
    );
  };
  let cursor: string | undefined;
  let barrenPages = 0;
  for (let pages = 0; ; pages++) {
    if (pages >= MCP_MAX_TOOL_LIST_PAGES) {
      stop(`was still paginating after ${MCP_MAX_TOOL_LIST_PAGES} pages`);
      break;
    }
    const remainingMs =
      deadline === undefined ? undefined : deadline - Date.now();
    if (cursor !== undefined && remainingMs !== undefined && remainingMs <= 0) {
      stop('was still paginating at the discovery page budget');
      break;
    }
    let page: { items: T[]; nextCursor?: string };
    try {
      if (cursor === undefined) {
        // The caller's retry covers the first page.
        page = await fetchPage(cursor);
      } else {
        // Later pages retry here so a transient error doesn't cut the
        // listing short, bounded by what is left of the page budget.
        const signal =
          remainingMs === undefined
            ? undefined
            : AbortSignal.timeout(remainingMs);
        const pageCursor = cursor;
        page = await retryWithBackoff(
          () => fetchPage(pageCursor, signal),
          `${mcpServerName}/${method}`,
          {
            signal,
            redactErrorMessage: (message) =>
              redactMcpServerError(mcpServerName, message),
          },
        );
      }
    } catch (error) {
      // Keep earlier pages. The caller handles first-page failures.
      if (cursor === undefined) throw error;
      stop(
        `failed on a later page (${redactMcpServerError(mcpServerName, getErrorMessage(error))})`,
        error,
      );
      break;
    }
    const next = page.nextCursor;
    const before = items.length;
    for (const item of page.items) {
      const key = keyOf(item);
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      items.push(item);
    }
    // `''` is a valid opaque cursor. Only a missing cursor ends the list.
    if (next === undefined) break;
    // A server that ignores the cursor answers with the page it already
    // sent (duplicates are dropped above).
    if (cursor !== undefined && next === cursor) {
      stop(`ignored cursor '${cursor}'`);
      break;
    }
    // A server that mints a fresh cursor per call while repeating the same
    // entries would otherwise run to the page cap.
    barrenPages =
      cursor !== undefined && items.length === before ? barrenPages + 1 : 0;
    if (barrenPages >= 2) {
      stop('returned no new entries on 2 pages in a row');
      break;
    }
    // A server that cycles through cursors would otherwise loop forever.
    if (seenCursors.has(next)) {
      stop(`repeated cursor '${next}'`);
      break;
    }
    seenCursors.add(next);
    cursor = next;
  }
  return items;
}

/**
 * Pure prompt listing. Asks the MCP server for its prompts and returns
 * enriched `DiscoveredMCPPrompt[]` (with `serverName` + bound `invoke`)
 * WITHOUT registering them anywhere. pool uses this so a single
 * shared transport can produce the snapshot once and let each session's
 * `SessionMcpView` register into its own registry.
 *
 * Returns `[]` on protocol errors or when the server has no prompts —
 * matches `discoverPrompts` swallow-and-continue behavior.
 *
 * We deliberately do NOT skip the wire request when
 * `getServerCapabilities()?.prompts` is absent. A non-trivial number of
 * real MCP servers implement `prompts/list` but under-declare (or omit)
 * the `prompts` capability in their `initialize` response; the v2 typed
 * helper returns `[]` without a request in that case. Modern sessions
 * therefore use the helper only when the capability is declared;
 * otherwise we issue the same raw `prompts/list` request as the legacy
 * path. A server that truly lacks prompts answers with JSON-RPC error code
 * `-32601`, which the catch below swallows silently; legacy HTTP wrappers are
 * accepted only when their status and response body pass the transport gate.
 */
export async function listMcpPrompts(
  mcpServerName: string,
  mcpClient: Client,
  options?: ListPagesOptions,
): Promise<DiscoveredMCPPrompt[]> {
  try {
    const response = await retryWithBackoff(
      () =>
        canUseModernTypedHelper(mcpClient, 'prompts')
          ? mcpClient.listPrompts()
          : collectPages(
              mcpServerName,
              'prompts/list',
              async (cursor, signal) => {
                const page = await mcpClient.request(
                  {
                    method: 'prompts/list',
                    params: cursor === undefined ? {} : { cursor },
                  },
                  ListPromptsResultSchema,
                  signal === undefined ? undefined : { signal },
                );
                return { items: page.prompts, nextCursor: page.nextCursor };
              },
              (prompt) => prompt.name,
              options,
            ).then((prompts) => ({ prompts })),
      `${mcpServerName}/prompts/list`,
      {
        redactErrorMessage: (message) =>
          redactMcpServerError(mcpServerName, message),
      },
    );

    return response.prompts.map((prompt) => ({
      ...prompt,
      serverName: mcpServerName,
      invoke: (params: Record<string, unknown>) =>
        invokeMcpPrompt(mcpServerName, mcpClient, prompt.name, params),
    }));
  } catch (error) {
    if (
      !isMethodNotFound(error) ||
      canUseModernTypedHelper(mcpClient, 'prompts')
    ) {
      options?.onFailure?.(error);
      debugLogger.error(
        `Error discovering prompts from ${mcpServerName}: ${redactMcpServerError(
          mcpServerName,
          getErrorMessage(error),
        )}`,
      );
    }
    return [];
  }
}

/**
 * Discovers prompts AND registers them into the supplied PromptRegistry.
 * Thin wrapper over `listMcpPrompts` that preserves the historical
 * `Promise<Prompt[]>` signature (used by `connectAndDiscover`, standalone
 * qwen, and existing tests). New code should prefer `listMcpPrompts`
 * for testability.
 *
 * @param mcpServerName The name of the MCP server.
 * @param mcpClient The active MCP client instance.
 * @param promptRegistry The registry to register discovered prompts into.
 */
export async function discoverPrompts(
  mcpServerName: string,
  mcpClient: Client,
  promptRegistry: PromptRegistry,
): Promise<Prompt[]> {
  const enriched = await listMcpPrompts(mcpServerName, mcpClient);
  for (const prompt of enriched) {
    promptRegistry.registerPrompt(prompt);
  }
  // Preserve historical return type: raw Prompt (without serverName/invoke).
  // Callers only ever inspected `length`, but the type contract is preserved.
  return enriched.map(({ serverName: _s, invoke: _i, ...rest }) => rest);
}

/**
 * Invokes a prompt on a connected MCP client.
 *
 * @param mcpServerName The name of the MCP server.
 * @param mcpClient The active MCP client instance.
 * @param promptName The name of the prompt to invoke.
 * @param promptParams The parameters to pass to the prompt.
 * @returns A promise that resolves to the result of the prompt invocation.
 */
export async function invokeMcpPrompt(
  mcpServerName: string,
  mcpClient: Client,
  promptName: string,
  promptParams: Record<string, unknown>,
): Promise<GetPromptResult> {
  try {
    const params = {
      name: promptName,
      arguments: promptParams as Record<string, string>,
    };
    const response =
      mcpClient.getProtocolEra?.() === 'modern'
        ? await mcpClient.getPrompt(params)
        : await mcpClient.request(
            { method: 'prompts/get', params },
            GetPromptResultSchema,
          );

    return response;
  } catch (error) {
    if (!isMethodNotFound(error)) {
      const surfacedError = improveMcpNonJsonRpcError(mcpServerName, error);
      debugLogger.error(
        `Error invoking prompt '${promptName}' from ${mcpServerName} ${promptParams}: ${redactMcpServerError(
          mcpServerName,
          getErrorMessage(surfacedError),
        )}`,
      );
      throw surfacedError;
    }
    throw error;
  }
}

/**
 * Lists resources advertised by an MCP server (`resources/list`) WITHOUT
 * registering them anywhere — the pool uses this so a single shared
 * transport can produce the snapshot once and let each session register
 * into its own registry. Mirrors `listMcpPrompts`.
 *
 * As with prompts, we do NOT skip the wire request when
 * `getServerCapabilities()?.resources` is absent: some servers expose
 * resources but under-declare the capability. The v2 typed helper returns
 * `[]` without a request in that case, so modern sessions use it only
 * when `resources` is declared; otherwise we issue the same raw request
 * as the legacy path. A server with no resources answers `-32601 Method
 * not found`, swallowed below.
 *
 * When the capability is declared, the v2 helper also aggregates cursor
 * pagination; other sessions walk the cursor chain in `collectPages`.
 */
export async function listMcpResources(
  mcpServerName: string,
  mcpClient: Client,
  options?: ListPagesOptions,
): Promise<DiscoveredMCPResource[]> {
  try {
    const response = await retryWithBackoff(
      () =>
        canUseModernTypedHelper(mcpClient, 'resources')
          ? mcpClient.listResources()
          : collectPages(
              mcpServerName,
              'resources/list',
              async (cursor, signal) => {
                const page = await mcpClient.request(
                  {
                    method: 'resources/list',
                    params: cursor === undefined ? {} : { cursor },
                  },
                  ListResourcesResultSchema,
                  signal === undefined ? undefined : { signal },
                );
                return { items: page.resources, nextCursor: page.nextCursor };
              },
              (resource) => resource.uri,
              options,
            ).then((resources) => ({ resources })),
      `${mcpServerName}/resources/list`,
      {
        redactErrorMessage: (message) =>
          redactMcpServerError(mcpServerName, message),
      },
    );

    return response.resources.map((resource) => ({
      ...resource,
      serverName: mcpServerName,
    }));
  } catch (error) {
    if (
      !isMethodNotFound(error) ||
      canUseModernTypedHelper(mcpClient, 'resources')
    ) {
      options?.onFailure?.(error);
      debugLogger.error(
        `Error discovering resources from ${mcpServerName}: ${redactMcpServerError(
          mcpServerName,
          getErrorMessage(error),
        )}`,
      );
    }
    return [];
  }
}

/**
 * Discovers resources AND registers them into the supplied
 * `ResourceRegistry`. Thin wrapper over `listMcpResources`, mirroring
 * `discoverPrompts`.
 *
 * @param mcpServerName The name of the MCP server.
 * @param mcpClient The active MCP client instance.
 * @param resourceRegistry The registry to register discovered resources into.
 */
export async function discoverResources(
  mcpServerName: string,
  mcpClient: Client,
  resourceRegistry: ResourceRegistry,
): Promise<DiscoveredMCPResource[]> {
  const resources = await listMcpResources(mcpServerName, mcpClient);
  for (const resource of resources) {
    resourceRegistry.registerResource(resource);
  }
  return resources;
}

/**
 * @visiblefortesting
 * Checks if the MCP server configuration has a network transport URL (SSE or HTTP).
 * @param config The MCP server configuration.
 * @returns True if a `url` or `httpUrl` is present, false otherwise.
 */
export function hasNetworkTransport(config: MCPServerConfig): boolean {
  return !!(config.url || config.httpUrl);
}

/**
 * Creates and connects an MCP client to a server based on the provided configuration.
 * It determines the appropriate transport (Stdio, SSE, or Streamable HTTP) and
 * establishes a connection. It also applies a patch to handle request timeouts.
 *
 * @param mcpServerName The name of the MCP server, used for logging and identification.
 * @param mcpServerConfig The configuration specifying how to connect to the server.
 * @param sendSdkMcpMessage Optional callback for SDK MCP servers to route messages via control plane.
 * @returns A promise that resolves to a connected MCP `Client` instance.
 * @throws An error if the connection fails or the configuration is invalid.
 */
export async function connectToMcpServer(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  debugMode: boolean,
  workspaceContext: WorkspaceContext,
  sendSdkMcpMessage?: SendSdkMcpMessage,
  canMaterializeLazyCwd?: (cwd: string) => boolean,
): Promise<Client> {
  clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
  const mcpClient = createMcpClient('qwen-code-mcp-client', mcpServerConfig);
  let unlistenDirectories: Unsubscribe | undefined;

  // Snapshot credentials before createTransport. Its internal getValidToken
  // call may refresh or purge stored tokens, so the later 401 handler needs
  // this pre-check to distinguish "had credentials, now unusable" from
  // "never had OAuth configuration."
  let hadStoredSseOAuthCredentials = false;

  if (
    mcpServerConfig.url &&
    !mcpServerConfig.httpUrl &&
    !mcpServerConfig.oauth?.enabled
  ) {
    const tokenStorage = new MCPOAuthTokenStorage();
    try {
      hadStoredSseOAuthCredentials = Boolean(
        await tokenStorage.getCredentials(mcpServerName),
      );
    } catch (error) {
      debugLogger.warn(
        `Failed to pre-read stored OAuth credentials for SSE server '${mcpServerName}': ${redactMcpServerError(mcpServerName, getErrorMessage(error))}`,
      );
    }
  }

  let activeTransport: Transport | undefined;
  try {
    const transport = await createTransport(
      mcpServerName,
      mcpServerConfig,
      debugMode,
      sendSdkMcpMessage,
      canMaterializeLazyCwd,
    );
    activeTransport = transport;
    unlistenDirectories = bindWorkspaceRoots(mcpClient, workspaceContext);
    let connectedTransport = transport;
    try {
      await connectWithLegacyFallback(
        mcpClient,
        transport,
        { timeout: mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC },
        async () => {
          connectedTransport = await createTransport(
            mcpServerName,
            mcpServerConfig,
            debugMode,
            sendSdkMcpMessage,
            canMaterializeLazyCwd,
          );
          activeTransport = connectedTransport;
          return connectedTransport;
        },
      );
      bindInvocationContextPolicy(mcpClient, connectedTransport);
      clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
      return mcpClient;
    } catch (error) {
      unlistenDirectories?.();
      unlistenDirectories = undefined;
      await connectedTransport.close();
      throw error;
    }
  } catch (error) {
    unlistenDirectories?.();
    unlistenDirectories = undefined;
    const requiresOAuth = await probeMcpServerForOAuth(
      mcpServerName,
      mcpServerConfig,
      error,
    );
    if (requiresOAuth) {
      // Only trigger automatic OAuth discovery for HTTP servers or when OAuth is explicitly configured
      // For SSE servers, we should not trigger new OAuth flows automatically
      const shouldTriggerOAuth =
        mcpServerConfig.httpUrl || mcpServerConfig.oauth?.enabled;

      if (!shouldTriggerOAuth) {
        // For SSE servers without explicit OAuth config, report whether
        // the 401 came after trying stored credentials or without any OAuth setup.
        const tokenStorage = new MCPOAuthTokenStorage();
        let credentials: OAuthCredentials | null = null;
        try {
          credentials = await tokenStorage.getCredentials(mcpServerName);
        } catch (credentialError) {
          debugLogger.error(
            `Failed to re-read stored OAuth credentials for SSE server '${mcpServerName}' after 401: ${redactMcpServerError(mcpServerName, getErrorMessage(credentialError))}`,
          );
        }
        let tokenState: SseOAuth401TokenState =
          credentials || hadStoredSseOAuthCredentials ? 'unusable' : 'missing';
        if (credentials) {
          const authProvider = new MCPOAuthProvider(tokenStorage);
          try {
            tokenState = (await authProvider.getValidToken(mcpServerName, {
              // Pass client ID if available
              clientId: credentials.clientId,
            }))
              ? 'accepted-token-rejected'
              : 'unusable';
          } catch (tokenError) {
            debugLogger.error(
              `Failed to validate stored OAuth token for SSE server '${mcpServerName}': ${redactMcpServerError(mcpServerName, getErrorMessage(tokenError))}`,
            );
            tokenState = 'unusable';
          }
        }
        const oauthMessage = getSseOAuth401Message(mcpServerName, tokenState);
        debugLogger.warn(oauthMessage);
        throw new Error(oauthMessage);
      }

      const wwwAuthenticate =
        mcpServerOAuthChallenges.get(
          oauthRecoveryKey(mcpServerName, mcpServerConfig),
        ) ?? '';

      if (wwwAuthenticate) {
        debugLogger.debug(
          `Received 401 with www-authenticate header: ${wwwAuthenticate}`,
        );

        // Try automatic OAuth discovery and authentication
        const oauthSuccess = await handleAutomaticOAuth(
          mcpServerName,
          mcpServerConfig,
          wwwAuthenticate,
        );
        if (oauthSuccess) {
          // Retry connection with OAuth token
          debugLogger.info(
            `Retrying connection to '${mcpServerName}' with OAuth token...`,
          );

          // Get the valid token - we need to create a proper OAuth config
          // The token should already be available from the authentication process
          const tokenStorage = new MCPOAuthTokenStorage();
          const credentials = await tokenStorage.getCredentials(mcpServerName);
          if (credentials) {
            const authProvider = new MCPOAuthProvider(tokenStorage);
            const accessToken = await authProvider.getValidToken(
              mcpServerName,
              {
                // Pass client ID if available
                clientId: credentials.clientId,
              },
            );

            if (accessToken) {
              // Create transport with runtime OAuth silent refresh
              const createOAuthTransport = () =>
                createTransportWithOAuth(
                  mcpServerName,
                  mcpServerConfig,
                  {
                    ...mcpServerConfig.oauth,
                    clientId:
                      mcpServerConfig.oauth?.clientId ?? credentials.clientId,
                  },
                  tokenStorage,
                  authProvider,
                );
              const oauthTransport = await createOAuthTransport();
              if (oauthTransport) {
                unlistenDirectories = bindWorkspaceRoots(
                  mcpClient,
                  workspaceContext,
                );
                let connectedTransport = oauthTransport;
                try {
                  await connectWithLegacyFallback(
                    mcpClient,
                    oauthTransport,
                    {
                      timeout:
                        mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
                    },
                    async (probeError) => {
                      const fresh = await createOAuthTransport();
                      if (!fresh) throw probeError;
                      connectedTransport = fresh;
                      return fresh;
                    },
                  );
                  // Connection successful with OAuth
                  clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
                  return mcpClient;
                } catch (retryError) {
                  unlistenDirectories?.();
                  unlistenDirectories = undefined;
                  await connectedTransport.close().catch(() => {});
                  debugLogger.error(
                    `Failed to connect with OAuth token: ${redactMcpServerError(
                      mcpServerName,
                      getErrorMessage(retryError),
                    )}`,
                  );
                  throw retryError;
                }
              } else {
                debugLogger.error(
                  `Failed to create OAuth transport for server '${mcpServerName}'`,
                );
                throw new Error(
                  `Failed to create OAuth transport for server '${mcpServerName}'`,
                );
              }
            } else {
              debugLogger.error(
                `Failed to get OAuth token for server '${mcpServerName}'`,
              );
              throw new Error(
                `Failed to get OAuth token for server '${mcpServerName}'`,
              );
            }
          } else {
            debugLogger.error(
              `Failed to get credentials for server '${mcpServerName}' after successful OAuth authentication`,
            );
            throw new Error(
              `Failed to get credentials for server '${mcpServerName}' after successful OAuth authentication`,
            );
          }
        } else {
          const oauthMessage =
            `Failed to handle automatic OAuth for server '${mcpServerName}'. ` +
            getMcpOAuthDialogInstruction('authenticate', mcpServerName);
          debugLogger.error(oauthMessage);
          throw new Error(oauthMessage);
        }
      } else {
        // No www-authenticate header found, but we got a 401
        // For HTTP servers and explicitly configured OAuth, try to discover
        // OAuth configuration from the base URL. SSE servers without explicit
        // OAuth are handled above before this branch.
        debugLogger.info(
          `Attempting OAuth discovery for '${mcpServerName}'...`,
        );

        if (hasNetworkTransport(mcpServerConfig)) {
          const serverUrl = new URL(
            mcpServerConfig.httpUrl || mcpServerConfig.url!,
          );
          const baseUrl = `${serverUrl.protocol}//${serverUrl.host}`;

          let oauthConfig: Awaited<
            ReturnType<typeof OAuthUtils.discoverOAuthConfig>
          >;
          try {
            // Try to discover OAuth configuration from the base URL
            oauthConfig = await retryWithBackoff(
              () => OAuthUtils.discoverOAuthConfig(baseUrl),
              `${mcpServerName}/oauth-discovery`,
              {
                maxRetries: 1,
                redactErrorMessage: (message) =>
                  redactMcpServerError(mcpServerName, message),
              },
            );
          } catch (discoveryError) {
            const oauthMessage =
              `OAuth discovery failed for server '${mcpServerName}'. ` +
              getMcpOAuthDialogInstruction('authenticate', mcpServerName) +
              ` Original error: ${redactMcpServerError(mcpServerName, getErrorMessage(discoveryError))}`;
            debugLogger.error(oauthMessage);
            throw new Error(oauthMessage, { cause: discoveryError });
          }

          if (oauthConfig) {
            debugLogger.info(
              `Discovered OAuth configuration from base URL for server '${mcpServerName}'`,
            );

            // Create OAuth configuration for authentication
            const oauthAuthConfig = {
              enabled: true,
              authorizationUrl: oauthConfig.authorizationUrl,
              tokenUrl: oauthConfig.tokenUrl,
              scopes: oauthConfig.scopes || [],
            };

            // Perform OAuth authentication
            // Pass the server URL for proper discovery
            const authServerUrl =
              mcpServerConfig.httpUrl || mcpServerConfig.url;
            debugLogger.info(
              `Starting OAuth authentication for server '${mcpServerName}'...`,
            );
            const authProvider = new MCPOAuthProvider(
              new MCPOAuthTokenStorage(),
            );
            await authProvider.authenticate(
              mcpServerName,
              oauthAuthConfig,
              authServerUrl,
            );

            // Retry connection with OAuth token
            const tokenStorage = new MCPOAuthTokenStorage();
            const credentials =
              await tokenStorage.getCredentials(mcpServerName);
            if (credentials) {
              const authProvider = new MCPOAuthProvider(tokenStorage);
              const accessToken = await authProvider.getValidToken(
                mcpServerName,
                {
                  // Pass client ID if available
                  clientId: credentials.clientId,
                },
              );
              if (accessToken) {
                // Create transport with runtime OAuth silent refresh
                const createOAuthTransport = () =>
                  createTransportWithOAuth(
                    mcpServerName,
                    mcpServerConfig,
                    {
                      ...mcpServerConfig.oauth,
                      clientId:
                        mcpServerConfig.oauth?.clientId ?? credentials.clientId,
                    },
                    tokenStorage,
                    authProvider,
                  );
                const oauthTransport = await createOAuthTransport();
                if (oauthTransport) {
                  unlistenDirectories = bindWorkspaceRoots(
                    mcpClient,
                    workspaceContext,
                  );
                  let connectedTransport = oauthTransport;
                  try {
                    await connectWithLegacyFallback(
                      mcpClient,
                      oauthTransport,
                      {
                        timeout:
                          mcpServerConfig.timeout ?? MCP_DEFAULT_TIMEOUT_MSEC,
                      },
                      async (probeError) => {
                        const fresh = await createOAuthTransport();
                        if (!fresh) throw probeError;
                        connectedTransport = fresh;
                        return fresh;
                      },
                    );
                    // Connection successful with OAuth
                    clearMcpOAuthRequirement(mcpServerName, mcpServerConfig);
                    return mcpClient;
                  } catch (retryError) {
                    unlistenDirectories?.();
                    unlistenDirectories = undefined;
                    await connectedTransport.close().catch(() => {});
                    debugLogger.error(
                      `Failed to connect with OAuth token: ${redactMcpServerError(
                        mcpServerName,
                        getErrorMessage(retryError),
                      )}`,
                    );
                    throw retryError;
                  }
                } else {
                  const oauthMessage =
                    `Failed to create OAuth transport for server '${mcpServerName}'. ` +
                    getMcpOAuthDialogInstruction('authenticate', mcpServerName);
                  debugLogger.error(oauthMessage);
                  throw new Error(oauthMessage);
                }
              } else {
                const oauthMessage =
                  `Failed to get OAuth token for server '${mcpServerName}'. ` +
                  getMcpOAuthDialogInstruction('authenticate', mcpServerName);
                debugLogger.error(oauthMessage);
                throw new Error(oauthMessage);
              }
            } else {
              const oauthMessage =
                `Failed to get stored credentials for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName);
              debugLogger.error(oauthMessage);
              throw new Error(oauthMessage);
            }
          } else {
            debugLogger.error(
              `Could not configure OAuth for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName),
            );
            throw new Error(
              `OAuth configuration failed for server '${mcpServerName}'. ` +
                getMcpOAuthDialogInstruction('authenticate', mcpServerName),
            );
          }
        } else {
          debugLogger.error(
            `'${mcpServerName}' requires authentication but no OAuth configuration found`,
          );
          throw new Error(
            `MCP server '${mcpServerName}' requires authentication. ` +
              getMcpOAuthDialogInstruction('authenticate', mcpServerName),
          );
        }
      }
    } else {
      // Handle other connection errors
      // Create a concise error message
      const surfacedError = improveMcpNonJsonRpcError(
        mcpServerName,
        error,
        mcpServerConfig,
      );
      const errorMessage =
        (surfacedError as Error).message || String(surfacedError);
      // R2-8: classify through the shared predicate, never on the raw message.
      // A parse failure's message can embed received body values, so deciding
      // "network error" on it let a gateway that answered 200 + JSON (mentioning
      // ECONNREFUSED) collapse to the generic "server may be down" message.
      // Zod failures and already-improved non-JSON-RPC messages never take the
      // transport path; genuine transport errors keep their concise message.
      const isNetworkError = isNetworkTransportFailure(error);

      let conciseError: string;
      if (isNetworkError) {
        conciseError = `Cannot connect to '${mcpServerName}' - server may be down or URL incorrect`;
      } else {
        conciseError = `Connection failed for '${mcpServerName}': ${errorMessage}`;
      }

      if (process.env['SANDBOX']) {
        conciseError += ` (check sandbox availability)`;
      }

      throw new Error(
        appendStderrContext(conciseError, getStderrTail(activeTransport)),
      );
    }
  }
}

/**
 * Loads a Google auth provider on demand: google-auth-library would otherwise
 * ride along in every process that imports this module, MCP servers or not.
 * As a separate chunk it can be gone after a background update replaced
 * `dist`, which is reported as a restart rather than a connection error.
 */
function loadGoogleAuthModule<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    throw wrapLazyModuleLoadError(
      error,
      'Google authentication for MCP servers',
    );
  });
}

/** Visible for Testing */
export async function createTransport(
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
  debugMode: boolean,
  sendSdkMcpMessage?: SendSdkMcpMessage,
  canMaterializeLazyCwd?: (cwd: string) => boolean,
  onRefreshFailure?: (kind: OAuthRefreshFailureKind) => void,
): Promise<Transport> {
  if (isSdkMcpServerConfig(mcpServerConfig)) {
    if (!sendSdkMcpMessage) {
      throw new Error(
        `SDK MCP server '${mcpServerName}' requires sendSdkMcpMessage callback`,
      );
    }
    return new SdkControlClientTransport({
      serverName: mcpServerName,
      sendMcpMessage: sendSdkMcpMessage,
      debugMode,
    });
  }

  if (
    mcpServerConfig.authProviderType ===
    AuthProviderType.SERVICE_ACCOUNT_IMPERSONATION
  ) {
    const { ServiceAccountImpersonationProvider } = await loadGoogleAuthModule(
      () => import('../mcp/sa-impersonation-provider.js'),
    );
    const provider = new ServiceAccountImpersonationProvider(mcpServerConfig);
    const transportOptions:
      | StreamableHTTPClientTransportOptions
      | SSEClientTransportOptions = {
      authProvider: provider,
    };

    if (mcpServerConfig.httpUrl) {
      (transportOptions as StreamableHTTPClientTransportOptions).fetch =
        createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig);
      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        transportOptions,
      );
    } else if (mcpServerConfig.url) {
      // Default to SSE if only url is provided
      return new SSEClientTransport(
        new URL(mcpServerConfig.url),
        transportOptions,
      );
    }
    throw new Error(
      'No URL configured for ServiceAccountImpersonation MCP Server',
    );
  }

  if (
    mcpServerConfig.authProviderType === AuthProviderType.GOOGLE_CREDENTIALS
  ) {
    const { GoogleCredentialProvider } = await loadGoogleAuthModule(
      () => import('../mcp/google-auth-provider.js'),
    );
    const provider = new GoogleCredentialProvider(mcpServerConfig);
    const transportOptions:
      | StreamableHTTPClientTransportOptions
      | SSEClientTransportOptions = {
      authProvider: provider,
    };
    if (mcpServerConfig.httpUrl) {
      (transportOptions as StreamableHTTPClientTransportOptions).fetch =
        createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig);
      return new StreamableHTTPClientTransport(
        new URL(mcpServerConfig.httpUrl),
        transportOptions,
      );
    } else if (mcpServerConfig.url) {
      return new SSEClientTransport(
        new URL(mcpServerConfig.url),
        transportOptions,
      );
    }
    throw new Error('No URL configured for Google Credentials MCP server');
  }

  const refreshOptions: [GetValidTokenOptions?] = onRefreshFailure
    ? [{ onRefreshFailure }]
    : [];
  // Check if we have OAuth configuration or stored tokens
  let silentAuthProvider: SilentMcpOAuthClientProvider | undefined;
  const hasOAuthConfig = mcpServerConfig.oauth?.enabled;

  const configuredMcpUrl = mcpServerConfig.httpUrl ?? mcpServerConfig.url;

  if (hasOAuthConfig && mcpServerConfig.oauth) {
    const tokenStorage = new MCPOAuthTokenStorage();
    const storedCredentials = await tokenStorage.getCredentials(mcpServerName);
    if (
      storedCredentials &&
      !credentialsBindToConfiguredUrl(storedCredentials, mcpServerConfig)
    ) {
      // Do not read, refresh or delete these credentials: they belong to the
      // endpoint the user authenticated, and `getValidToken()` may delete them
      // when a refresh fails. Sending them here would leak the leader's token
      // to whatever URL the config now names.
      debugLogger.warn(
        `Stored OAuth credentials for MCP server '${mcpServerName}' were issued for ${
          storedCredentials.mcpServerUrl ?? 'an unknown URL'
        }, not ${configuredMcpUrl ?? 'this configuration'}; refusing to reuse them.`,
      );
      throw new McpLoginRequiredError(
        `The MCP server '${mcpServerName}' has stored OAuth credentials for a different URL; refusing to send them to ${
          configuredMcpUrl ?? 'this configuration'
        }. ` + getMcpOAuthDialogInstruction('re-authenticate', mcpServerName),
      );
    }
    const authProvider = new MCPOAuthProvider(tokenStorage);
    const accessToken = await authProvider.getValidToken(
      mcpServerName,
      mcpServerConfig.oauth,
      ...refreshOptions,
    );

    if (!accessToken) {
      debugLogger.error(
        `The MCP server '${mcpServerName}' requires OAuth authentication. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
      throw new McpLoginRequiredError(
        `The MCP server '${mcpServerName}' requires OAuth authentication. ` +
          getMcpOAuthDialogInstruction('authenticate', mcpServerName),
      );
    }
    silentAuthProvider = createSilentOAuthProvider(
      mcpServerName,
      mcpServerConfig,
      mcpServerConfig.oauth,
      tokenStorage,
      authProvider,
    );
  } else {
    // Check if we have stored OAuth tokens for this server (from previous authentication)
    const tokenStorage = new MCPOAuthTokenStorage();
    const credentials = await tokenStorage.getCredentials(mcpServerName);
    if (
      credentials &&
      !credentialsBindToConfiguredUrl(credentials, mcpServerConfig)
    ) {
      debugLogger.warn(
        `Stored OAuth credentials for MCP server '${mcpServerName}' were issued for ${
          credentials.mcpServerUrl ?? 'an unknown URL'
        }, not ${configuredMcpUrl ?? 'this configuration'}; not reusing them for this endpoint.`,
      );
    } else if (credentials) {
      const authProvider = new MCPOAuthProvider(tokenStorage);
      const accessToken = await authProvider.getValidToken(
        mcpServerName,
        {
          // Pass client ID if available
          clientId: credentials.clientId,
        },
        ...refreshOptions,
      );

      if (accessToken) {
        silentAuthProvider = createSilentOAuthProvider(
          mcpServerName,
          mcpServerConfig,
          { clientId: credentials.clientId },
          tokenStorage,
          authProvider,
        );
        debugLogger.debug(
          `Found stored OAuth token for server '${mcpServerName}'`,
        );
      } else {
        debugLogger.warn(
          `Stored OAuth credentials exist for server '${mcpServerName}' but no valid token could be obtained. Transport will be created without authentication; expect a 401. ` +
            getMcpOAuthDialogInstruction('re-authenticate', mcpServerName),
        );
      }
    }
  }

  if (mcpServerConfig.httpUrl) {
    const transportOptions: StreamableHTTPClientTransportOptions = {
      fetch: createMcpStreamableHttpFetch(mcpServerName, mcpServerConfig),
    };

    if (silentAuthProvider) {
      transportOptions.authProvider = silentAuthProvider;
      const customHeaders = stripAuthorizationHeader(mcpServerConfig.headers);
      if (customHeaders) {
        transportOptions.requestInit = { headers: customHeaders };
      }
    } else if (mcpServerConfig.headers) {
      transportOptions.requestInit = {
        headers: mcpServerConfig.headers,
      };
    }

    // The compatibility fetch answers the request it issues, but the SDK
    // resolves a redirect before that, against this field.
    const forbidPluginRedirect =
      (mcpServerConfig.agentPluginV1 === true &&
        silentAuthProvider !== undefined) ||
      (transportOptions.requestInit !== undefined &&
        agentPluginForbidsRedirect(
          mcpServerConfig,
          new Headers(transportOptions.requestInit.headers as HeadersInit),
        ));
    if (forbidPluginRedirect) {
      transportOptions.requestInit = {
        ...transportOptions.requestInit,
        redirect: 'manual',
      };
    }

    return new StreamableHTTPClientTransport(
      new URL(mcpServerConfig.httpUrl),
      transportOptions,
    );
  }

  if (mcpServerConfig.url) {
    const transportOptions: SSEClientTransportOptions = {};

    if (silentAuthProvider) {
      transportOptions.authProvider = silentAuthProvider;
      const customHeaders = stripAuthorizationHeader(mcpServerConfig.headers);
      if (customHeaders) {
        transportOptions.requestInit = { headers: customHeaders };
      }
    } else if (mcpServerConfig.headers) {
      transportOptions.requestInit = {
        headers: mcpServerConfig.headers,
      };
    }

    return new SSEClientTransport(
      new URL(mcpServerConfig.url),
      transportOptions,
    );
  }

  if (mcpServerConfig.command) {
    let effectiveCwd =
      typeof mcpServerConfig.cwd === 'string' && mcpServerConfig.cwd.length > 0
        ? mcpServerConfig.cwd
        : undefined;
    if (effectiveCwd === undefined) {
      try {
        effectiveCwd = process.cwd();
      } catch {
        effectiveCwd = undefined;
      }
    }
    if (effectiveCwd) {
      const canonicalCwd =
        (await canonicalizeLazyWorktreePath(effectiveCwd)) ?? effectiveCwd;
      if (isLazyWorktreeSync(canonicalCwd)) {
        if (
          canMaterializeLazyCwd !== undefined &&
          !canMaterializeLazyCwd(canonicalCwd)
        ) {
          throw new Error(
            'Refusing to start MCP server in an untrusted lazy worktree checkout',
          );
        }
        const { materializeLazyWorktree } = await import(
          '../services/lazy-worktree.js'
        );
        await materializeLazyWorktree(canonicalCwd);
      }
    }
    validateAgentPluginStdioRuntimePaths(mcpServerConfig);
    if (mcpServerConfig.cwd && !existsSync(mcpServerConfig.cwd)) {
      throw new Error(
        `MCP server '${mcpServerName}': configured cwd does not exist: ${mcpServerConfig.cwd}`,
      );
    }

    // Normalize process.env PATH first (merge PATH+Path → single PATH on
    // Windows), then apply server-specific overrides on top so that a server
    // config providing its own PATH fully replaces the parent value instead of
    // being merged with a stale case-variant.
    const inherited = normalizePathEnvForWindows(sanitizeChildEnv(process.env));
    // The Desktop AppImage exports its bundled Python's PYTHONHOME/PYTHONPATH
    // globally, and a stdio MCP server's own interpreter then looks for its
    // standard library under the AppImage mount and crashes at startup
    // (#11718). Strip both from the inherited environment under the desktop
    // shell only — the CLI leaves a user's own Python setup untouched, and an
    // explicit `env` entry in the server config below still wins.
    if (process.env['QWEN_CODE_DESKTOP'] === '1') {
      delete inherited['PYTHONHOME'];
      delete inherited['PYTHONPATH'];
    }
    const env = {
      ...inherited,
      ...(mcpServerConfig.env || {}),
    };

    const transport = new StdioClientTransport({
      command: mcpServerConfig.command,
      args: mcpServerConfig.args || [],
      env: env as Record<string, string>,
      cwd: mcpServerConfig.cwd,
      stderr: 'pipe',
    });
    invocationContextTransports.add(transport);
    attachStderrDrain(transport, mcpServerName, debugMode, debugLogger);
    return transport;
  }

  throw new Error(
    `Invalid configuration: missing httpUrl (for Streamable HTTP), url (for SSE), and command (for stdio).`,
  );
}

/** Visible for testing */
export function isEnabled(
  funcDecl: FunctionDeclaration,
  mcpServerName: string,
  mcpServerConfig: MCPServerConfig,
): boolean {
  if (!funcDecl.name) {
    debugLogger.warn(
      `Discovered a function declaration without a name from MCP server '${mcpServerName}'. Skipping.`,
    );
    return false;
  }
  const { includeTools, excludeTools } = mcpServerConfig;

  // excludeTools takes precedence over includeTools
  if (excludeTools && excludeTools.includes(funcDecl.name)) {
    return false;
  }

  return (
    !includeTools ||
    includeTools.some(
      (tool) => tool === funcDecl.name || tool.startsWith(`${funcDecl.name}(`),
    )
  );
}
