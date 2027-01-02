/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isDeepStrictEqual } from 'node:util';
import { measureToolOutput } from './tool-output-size.js';
import { getCurrentToolCallSource } from '../code-mode/tool-call-runtime.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import type {
  ToolCallConfirmationDetails,
  ToolInvocation,
  ToolMcpConfirmationDetails,
  ToolResult,
  ToolResultDisplay,
  ToolConfirmationPayload,
  McpToolProgressData,
  McpAppResultDisplay,
  McpAppResourceCsp,
  McpAppResourcePermissions,
  McpAppToolResult,
  ToolConfirmationOutcome,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import { BaseDeclarativeTool, BaseToolInvocation, Kind } from './tools.js';
import type { CallableTool, FunctionCall, Part } from '@google/genai';
import { StructuredToolError, ToolErrorType } from './tool-error.js';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config, MCPServerConfig } from '../config/config.js';
import { isGatedMcpScope } from '../config/mcp-server-config.js';
import { getPlanExecutionPolicy } from '../core/plan-execution-policy.js';
import type { McpCallConnection } from './mcp-pool-entry.js';
import {
  BUNDLED_GENERATED_UI_APP_RESOURCE_UI,
  BUNDLED_GENERATED_UI_APP_VISIBILITY,
  BUNDLED_GENERATED_UI_SERVER,
  BUNDLED_GENERATED_UI_TOOL,
  BUNDLED_GENERATED_UI_TOOL_ANNOTATIONS,
  BUNDLED_GENERATED_UI_TOOL_DESCRIPTION,
  BUNDLED_GENERATED_UI_TOOL_PARAMETERS_JSON_SCHEMA,
  BUNDLED_GENERATED_UI_URI,
} from '../config/generated-ui.js';
import {
  coerceMcpFilterEntries,
  normalizeMcpIncludeEntry,
} from './mcp-session-config.js';
import { truncateToolOutput } from './truncation.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  clampInlineMediaPart,
  getMaxInlineMediaBytes,
  TOOL_RESULT_MEDIA_REMEDY,
} from '../core/inlineMediaLimit.js';
import {
  boundImageBuffer,
  ImageViewError,
  sniffBoundableImageMime,
} from '../utils/image-view.js';
import { getErrorMessage, isAbortError } from '../utils/errors.js';
import {
  getAllMCPServerStatuses,
  getMCPServerStatus,
  MCPServerStatus,
} from './mcp-status.js';
import {
  getInvocationContext,
  INVOCATION_CONTEXT_META_KEY,
} from '../utils/invocation-context.js';
import {
  generateLegacyMcpToolName,
  LEGACY_REDUCTION_HEAD_LENGTH,
  normalizeToolNameForProvider,
} from '../utils/tool-name-utils.js';
import { buildMcpClassifierInput } from './mcp-classifier-input.js';
import {
  boundedAppLimit,
  effectiveAppResourceTimeoutMs,
  MCP_APP_RESOURCE_MAX_BYTES_CEILING,
  MCP_APP_RESOURCE_MAX_BYTES_DEFAULT,
  MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
  MCP_APP_RESOURCE_TIMEOUT_MAX_MS,
  MCP_APP_RESOURCE_TIMEOUT_MIN_MS,
} from './mcp-app-resource-limits.js';

const debugLogger = createDebugLogger('MCP_TOOL');

/**
 * The dead-session responses an HTTP server emits right after a restart: it
 * comes back with a fresh `mcp-session-id` space and answers our stale id
 * with a `-32001` whose message phrases the session as not found /
 * terminated / expired. TWO decision sites must agree on exactly these
 * variants and both consume this single pattern:
 *
 *  - `MCP_CONNECTION_ERROR_PATTERNS` below (drives `shouldAttemptReconnect`)
 *  - the execution-timeout carve-out in `isExecutionTimeoutFailure`
 *
 * A divergence between the two would misroute a covered variant — either
 * into a hard EXECUTION_TIMEOUT the user has to retry by hand (carve-out
 * narrower than the matcher) or past the reconnect matcher (matcher narrower
 * than the carve-out). Keep this the single source of truth.
 */
const MCP_DEAD_SESSION_ERROR_PATTERN =
  /session (not found|terminated|expired)/i;
const MCP_LEGACY_DEAD_SESSION_REPLY_PATTERN = new RegExp(
  `^(?:MCP error -32001: )?(?:MCP )?${MCP_DEAD_SESSION_ERROR_PATTERN.source}\\.?$`,
  'i',
);

const MCP_CONNECTION_ERROR_PATTERNS = [
  /ECONNREFUSED/i,
  /ENOTFOUND/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /connection (closed|lost)/i,
  /not connected/i,
  /disconnected/i,
  /transport closed/i,
  // The server no longer knows our session id (see
  // `MCP_DEAD_SESSION_ERROR_PATTERN`) — the canonical failure right after an
  // HTTP server restart. Reconnect (a fresh `initialize`) is the remedy.
  MCP_DEAD_SESSION_ERROR_PATTERN,
];
// The MCP SDK's generic `RequestTimeout` code. It is emitted for both
// client-configured timeouts (`timeout` / `resetTimeoutOnProgress`) and
// server-side timeouts, so both collapse into a single EXECUTION_TIMEOUT
// classification here.
const MCP_REQUEST_TIMEOUT_CODE = -32001;

// Structural dead-session signal. Per the MCP spec, an HTTP server that no
// longer recognizes a request's `mcp-session-id` (the canonical state right
// after a restart) MUST answer the POST with 404. The v2 SDK
// (`@modelcontextprotocol/client`) surfaces that as `SdkHttpError` with
// `status === 404` (and a string `code`), while legacy transports report
// numeric `code === 404`. The prose a server wraps the 404 in is NOT
// spec-pinned — "Unknown session" or an empty body is just as dead as
// "Session not found" — so the structural 404 must trigger recovery on its
// own, alongside `MCP_DEAD_SESSION_ERROR_PATTERN` (which only covers
// enumerated phrasings) (issues #9944, #22754).
const MCP_DEAD_SESSION_HTTP_CODE = 404;
const MCP_METHOD_NOT_FOUND_CODE = -32601;

function isMcpRequestTimeout(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === MCP_REQUEST_TIMEOUT_CODE
  );
}

// The v2 SDK (`@modelcontextprotocol/client`) reports its own request
// timeouts as `SdkError` with a string code, never as JSON-RPC `-32001` —
// that code now only ever arrives from the server, so attributing it to the
// host's own limit misstates the failure. Structural check (like
// `isMcpRequestTimeout`) to keep the SDK import contained in mcp-client.ts.
const MCP_SDK_REQUEST_TIMEOUT_CODE = 'REQUEST_TIMEOUT';

function isMcpSdkRequestTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.name === 'SdkError' &&
    (error as { code?: unknown }).code === MCP_SDK_REQUEST_TIMEOUT_CODE
  );
}

function isJsonRpcMethodNotFoundText(text: string): boolean {
  const jsonStart = text.indexOf('{');
  if (jsonStart === -1) return false;
  try {
    const payload = JSON.parse(text.slice(jsonStart)) as {
      jsonrpc?: unknown;
      error?: { code?: unknown };
    };
    return (
      payload.jsonrpc === '2.0' &&
      payload.error?.code === MCP_METHOD_NOT_FOUND_CODE
    );
  } catch {
    return false;
  }
}

function getSdkHttpErrorStatus(error: Error): number | undefined {
  const data = (error as { data?: unknown }).data;
  if (typeof data === 'object' && data !== null) {
    const dataStatus = (data as { status?: unknown }).status;
    if (typeof dataStatus === 'number') return dataStatus;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? status : undefined;
}

function isMcpDeadSessionHttpError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;

  if (error instanceof Error && error.name === 'SdkHttpError') {
    if (getSdkHttpErrorStatus(error) !== MCP_DEAD_SESSION_HTTP_CODE) {
      return false;
    }
    // Keep parity with `isBenignMcpMethodNotFound` in mcp-client.ts, which
    // treats HTTP 404 carrying a JSON-RPC -32601 body as benign.
    const data = (error as { data?: unknown }).data;
    const responseText =
      typeof data === 'object' &&
      data !== null &&
      typeof (data as { text?: unknown }).text === 'string'
        ? (data as { text: string }).text
        : error.message;
    return !isJsonRpcMethodNotFoundText(responseText);
  }

  // Legacy numeric HTTP status code (e.g. v1 StreamableHTTPError).
  // ProtocolError carries a JSON-RPC reply code, not an HTTP transport status.
  if (error instanceof Error && error.name === 'ProtocolError') {
    return false;
  }
  if (
    'code' in error &&
    (error as { code?: unknown }).code === MCP_DEAD_SESSION_HTTP_CODE
  ) {
    return !(
      error instanceof Error && isJsonRpcMethodNotFoundText(error.message)
    );
  }

  return false;
}

/**
 * The server answered the request with an error, so its connection works.
 * Structural check for the SDK's `ProtocolError`, as in
 * `isMcpSdkRequestTimeout`. HTTP and SSE can report a lost transport session
 * with a legacy `-32001` reply. Match the whole reply so an application error
 * like "Browser session expired" cannot end calls on a shared connection.
 */
function isMcpServerReply(
  error: unknown,
  connection: McpCallConnection,
): boolean {
  if (!(error instanceof Error) || error.name !== 'ProtocolError') return false;
  const { transportKind } = connection;
  return !(
    (transportKind === 'http' || transportKind === 'sse') &&
    isMcpRequestTimeout(error) &&
    MCP_LEGACY_DEAD_SESSION_REPLY_PATTERN.test(error.message.trim())
  );
}

/**
 * A `-32001` rejection only tells us the request never got a response. That is
 * a genuine execution timeout while the transport is believed healthy, but
 * when the server is known to be DISCONNECTED the same code just means the
 * connection died mid-request — which `handleReconnectOnError` can still
 * recover from by reconnecting and retrying. Classifying that as
 * EXECUTION_TIMEOUT would turn a recoverable transport failure into a hard
 * error the user has to retry by hand.
 *
 * Deliberately checks for a *recorded* DISCONNECTED rather than
 * `getMCPServerStatus(...) !== CONNECTED`: that getter reports DISCONNECTED
 * for servers it has never seen, so the simpler comparison would misroute
 * every timeout from a server whose status was never registered. Default to
 * "timeout" and only divert on positive evidence the transport is dead.
 *
 * A pooled call asks its own `connection`: the recorded status is one value
 * per server name for all sessions.
 */
function isExecutionTimeoutFailure(
  error: unknown,
  serverName: string,
  signal: AbortSignal,
  connection?: McpCallConnection,
): boolean {
  // A `-32001` that lands while the parent signal is aborted is the SDK's
  // abort rejection (forwarded by createParentAbortRace) or a timeout that
  // raced with a cancel. Classifying it as EXECUTION_TIMEOUT would count a
  // user cancellation against the timeout SLI, so the abort side wins.
  if (signal.aborted) return false;
  if (!isMcpRequestTimeout(error)) return false;
  // `-32001` doubles as the server's dead-session response code when it no
  // longer recognizes our `mcp-session-id` (typical right after an HTTP
  // server restart). That is a dead connection `handleReconnectOnError` can
  // repair, not an execution timeout — without this carve-out the error
  // would be reported as a timeout whenever the client-side status has not
  // flipped to DISCONNECTED yet (e.g. servers that keep no GET SSE stream),
  // and the reconnect path would never run (issue #9944). Consumes the same
  // `MCP_DEAD_SESSION_ERROR_PATTERN` as `MCP_CONNECTION_ERROR_PATTERNS` so
  // the reconnect matcher and this carve-out can never drift apart.
  if (MCP_DEAD_SESSION_ERROR_PATTERN.test(getErrorMessage(error))) {
    return false;
  }
  if (connection) return !connection.lost;
  const statuses = getAllMCPServerStatuses();
  return !(
    statuses.has(serverName) &&
    statuses.get(serverName) === MCPServerStatus.DISCONNECTED
  );
}

const PARENT_ABORT_OUTCOME = Symbol('parent_abort_outcome');

type ParentAbortOutcome = {
  [PARENT_ABORT_OUTCOME]: true;
  reason: unknown;
};

function createToolCallAbortError(): Error {
  return Object.assign(new Error('Tool call aborted'), { name: 'AbortError' });
}

function isParentAbortOutcome(value: unknown): value is ParentAbortOutcome {
  return (
    typeof value === 'object' && value !== null && PARENT_ABORT_OUTCOME in value
  );
}

function createParentAbortRace(
  signal: AbortSignal,
  forwardAbort?: (reason: unknown) => void,
): {
  promise: Promise<ParentAbortOutcome>;
  dispose: () => void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<ParentAbortOutcome>((resolve) => {
    onAbort = () => {
      const reason = createToolCallAbortError();
      // Freeze the parent outcome before forwarding to the SDK, whose abort
      // rejection uses the same -32001 code as a genuine request timeout.
      // Ordering-safe: resolve() queues its Promise.race reaction as a
      // microtask before forwardAbort triggers the SDK rejection, so the
      // parent outcome always wins the race.
      resolve({ [PARENT_ABORT_OUTCOME]: true, reason });
      forwardAbort?.(reason);
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  return {
    promise,
    dispose: () => {
      if (onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    },
  };
}

type ToolParams = Record<string, unknown>;

/**
 * Minimal interface for the raw MCP Client's callTool method.
 * This avoids a direct import of the MCP SDK in this file,
 * keeping the dependency contained in mcp-client.ts.
 */
export interface McpDirectClient {
  callTool(
    params: {
      name: string;
      arguments?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    },
    options?: {
      onprogress?: (progress: {
        progress: number;
        total?: number;
        message?: string;
      }) => void;
      timeout?: number;
      signal?: AbortSignal;
    },
  ): Promise<McpCallToolResult>;
  readResource?(
    params: { uri: string },
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<McpReadResourceResult>;
}

/** The result shape returned by MCP SDK Client.callTool(). */
type McpCallToolResult = McpAppToolResult;

interface McpReadResourceResult {
  contents: Array<{
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

const MCP_APP_RESOURCE_MIME_TYPE = 'text/html;profile=mcp-app';

// `extensionName`/`scope` ride along so a limit warning can name the source
// that actually declares the server — a `mcpServers.<name>` settings path is
// destructive advice for an extension-declared server (a same-named settings
// entry replaces the whole server object) and ineffective for a project one.
// `timeout` is the raw written value: `mcpTimeout` arrives already defaulted
// (`timeout ?? MCP_DEFAULT_TIMEOUT_MSEC`), so only this field tells a written
// server `timeout` apart from the default.
type McpAppResourceLimits = Pick<
  MCPServerConfig,
  | 'appResourceMaxBytes'
  | 'appResourceTimeoutMs'
  | 'extensionName'
  | 'scope'
  | 'timeout'
>;

// Discriminated union for MCP Content Blocks to ensure type safety.
type McpTextBlock = {
  type: 'text';
  text: string;
};

type McpMediaBlock = {
  type: 'image' | 'audio';
  mimeType: string;
  data: string;
};

type McpResourceBlock = {
  type: 'resource';
  resource: {
    text?: string;
    blob?: string;
    mimeType?: string;
  };
};

type McpResourceLinkBlock = {
  type: 'resource_link';
  uri: string;
  title?: string;
  name?: string;
};

type McpContentBlock =
  | McpTextBlock
  | McpMediaBlock
  | McpResourceBlock
  | McpResourceLinkBlock;

/**
 * MCP Tool Annotations as defined in the MCP specification.
 * These provide hints about a tool's behavior to help clients make decisions
 * about tool approval and safety.
 */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

class DiscoveredMCPToolInvocation extends BaseToolInvocation<
  ToolParams,
  ToolResult
> {
  private static readonly MAX_RECONNECT_RETRIES = 3;
  private static readonly UNSAFE_REPLAY_ERROR_MESSAGE =
    'MCP tool execution may have completed before the connection failed. Automatic replay was skipped because the call could not be verified as safe to replay. Do not retry automatically; verify the outcome before trying again.';

  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    readonly displayName: string,
    readonly registeredToolName: string,
    readonly permissionAliases: readonly string[],
    readonly trust?: boolean,
    params: ToolParams = {},
    private readonly cliConfig?: Config,
    private readonly mcpClient?: McpDirectClient,
    private readonly mcpTimeout?: number,
    private readonly mcpToolIdleTimeoutMs?: number,
    private readonly annotations?: McpToolAnnotations,
    private readonly allowInvocationContext: boolean = false,
    private readonly appResourceUri?: string,
    private readonly appResourceUi?: Record<string, unknown>,
    private readonly retryCount: number = 0,
    private readonly appResourceLimits?: McpAppResourceLimits,
    private readonly onAppResult?: (result: McpAppToolResult) => void,
  ) {
    super(params);
  }

  /**
   * The producer-carried identity permission matchers read the server
   * boundary from; see {@link ToolInvocation.mcpIdentity}.
   */
  get mcpIdentity(): { serverName: string; serverToolName: string } {
    return { serverName: this.serverName, serverToolName: this.serverToolName };
  }

  override async getDefaultPermission(): Promise<PermissionDecision> {
    // An explicit write must not inherit server trust or a matching allow rule.
    if (
      this.isPlanAuto() &&
      (this.annotations?.readOnlyHint === false ||
        this.annotations?.destructiveHint === true)
    ) {
      return 'deny';
    }
    // MCP servers explicitly marked as trusted bypass confirmation,
    // but only when the workspace folder is also trusted (security gate).
    return this.isServerTrusted() ? 'allow' : 'ask';
  }

  private autoRead = false;
  private replayRequiresPlanRead = false;

  private isPlanAuto(): boolean {
    return (
      this.cliConfig?.getApprovalMode?.() === ApprovalMode.PLAN &&
      getPlanExecutionPolicy(this.cliConfig) === ApprovalMode.AUTO
    );
  }

  override requiresAutoReviewOnAllow(): boolean {
    if (!this.isServerTrusted()) return false;
    this.autoRead = this.isNamedReadOnlyTool();
    return !this.autoRead;
  }

  isReadOnlyForPlan(): boolean {
    return !this.onAppResult && this.hasReadOnlyContract();
  }

  private hasReadOnlyContract(): boolean {
    const hints = this.annotations;
    return (
      hints?.readOnlyHint === true &&
      hints.destructiveHint === false &&
      hints.openWorldHint === false &&
      hints.idempotentHint !== false &&
      !this.appResourceUri &&
      !this.cliConfig?.getToolInvocationGuard?.()
    );
  }

  // Server trust also covers future tools. Require an individually named
  // tool and a consistent, closed-world read contract for this exception.
  private isNamedReadOnlyTool(): boolean {
    if (!this.hasReadOnlyContract()) return false;
    const server = this.cliConfig?.getMcpServers?.()?.[this.serverName];
    return (
      server?.trust === true &&
      !isGatedMcpScope(server.scope) &&
      Array.isArray(server.includeTools) &&
      server.includeTools.includes(this.serverToolName) &&
      !this.cliConfig?.getMcpServerUnavailableReason?.(this.serverName)
    );
  }

  private isServerTrusted(): boolean {
    return this.trust === true && this.cliConfig?.isTrustedFolder() === true;
  }

  /**
   * Constructs confirmation dialog details for an MCP tool call.
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const permissionRule = this.registeredToolName;

    const confirmationDetails: ToolMcpConfirmationDetails = {
      type: 'mcp',
      title: 'Confirm MCP Tool Execution',
      serverName: this.serverName,
      toolName: this.serverToolName,
      toolDisplayName: this.displayName,
      permissionRules: [permissionRule],
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
      },
    };
    return confirmationDetails;
  }

  /** The pool connection a call would use now, for a server of the pool. */
  private pooledConnection(): McpCallConnection | undefined {
    return (
      this.mcpClient &&
      this.cliConfig?.getMcpTransportPool?.()?.connectionOf(this.mcpClient)
    );
  }

  /**
   * Repair the connection for later calls. Returns the tool to repeat this
   * call with, or null when it must not be repeated: the repair failed, or the
   * session has another server or no such tool under these names by now.
   *
   * @param failed The pool connection the call was sent on, if any.
   */
  private async attemptReconnect(
    failed?: McpCallConnection,
  ): Promise<DiscoveredMCPTool | null> {
    if (!this.cliConfig) {
      return null;
    }

    try {
      debugLogger.info(
        `Attempting to reconnect MCP server '${this.serverName}'...`,
      );
      const toolRegistry = this.cliConfig.getToolRegistry();
      if (this.cliConfig.getMcpTransportPool?.()) {
        const manager = toolRegistry.getMcpClientManager();
        if (failed) {
          if (!(await manager.repairPooledConnection(this.serverName, failed)))
            return null;
          const repaired = toolRegistry.getTool(this.registeredToolName);
          return repaired instanceof DiscoveredMCPTool &&
            repaired.serverToolName === this.serverToolName
            ? repaired
            : null;
        }
        // The server this call went to was replaced by one of the pool, which
        // other sessions may be using.
        if (manager.reachesThroughPool(this.serverName)) return null;
      }
      await toolRegistry.discoverToolsForServer(
        this.serverName,
        this.onAppResult !== undefined,
      );

      const newTool = await toolRegistry.ensureTool(this.registeredToolName);
      if (newTool instanceof DiscoveredMCPTool) {
        debugLogger.info(
          `Successfully reconnected to MCP server '${this.serverName}'`,
        );
        return newTool;
      }
      return null;
    } catch (error) {
      debugLogger.error(
        `Failed to reconnect MCP server '${this.serverName}': ${error}`,
      );
      return null;
    }
  }

  private async handleReconnectOnError(
    error: unknown,
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    failed?: McpCallConnection,
  ): Promise<ToolResult> {
    debugLogger.error(`MCP server error '${this.serverName}': ${error}`);

    if (signal.aborted) {
      throw error;
    }

    if (!this.shouldAttemptReconnect(error, failed)) {
      throw error;
    }

    if (!this.cliConfig) {
      throw error;
    }

    if (!this.canSafelyReplay()) {
      // This specific call cannot be auto-replayed — its outcome is ambiguous
      // and re-running it could apply the side effect twice. The dead
      // connection itself is still repairable though: re-initialize the
      // server session and reload the tool registry so the NEXT call does not
      // inherit the stale session (issue #9944). Pre-fix, tools without
      // `readOnlyHint`/`idempotentHint` annotations never reached
      // `attemptReconnect`, so an HTTP server that restarted with a new
      // `mcp-session-id` stayed unusable until a full session restart.
      // Best-effort: if the reconnect fails we throw the same error as
      // before.
      await this.attemptReconnect(failed);
      throw new Error(DiscoveredMCPToolInvocation.UNSAFE_REPLAY_ERROR_MESSAGE);
    }

    if (this.retryCount < DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES) {
      debugLogger.info(
        `Reconnection attempt ${this.retryCount + 1}/${DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES} for MCP server '${this.serverName}'`,
      );
      const newTool = await this.attemptReconnect(failed);
      if (newTool) {
        const newInvocation = new DiscoveredMCPToolInvocation(
          newTool['mcpTool'],
          this.serverName,
          this.serverToolName,
          this.displayName,
          newTool.name,
          newTool.permissionAliases,
          newTool.trust,
          this.params,
          this.cliConfig,
          newTool['mcpClient'],
          newTool['mcpTimeout'],
          this.mcpToolIdleTimeoutMs,
          newTool.annotations,
          newTool['allowInvocationContext'] === true,
          newTool['appResourceUri'],
          newTool.appResourceUi,
          this.retryCount + 1,
          newTool.appResourceLimits,
        );
        if (
          !newInvocation.canSafelyReplay() ||
          (this.replayRequiresPlanRead && !newInvocation.isReadOnlyForPlan()) ||
          (this.autoRead && !newInvocation.isNamedReadOnlyTool())
        ) {
          throw new Error(
            DiscoveredMCPToolInvocation.UNSAFE_REPLAY_ERROR_MESSAGE,
          );
        }
        newInvocation.autoRead = this.autoRead;
        newInvocation.replayRequiresPlanRead = this.replayRequiresPlanRead;
        return newInvocation.execute(signal, updateOutput);
      }
    } else if (
      this.retryCount >= DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES
    ) {
      debugLogger.error(
        `Max reconnection attempts (${DiscoveredMCPToolInvocation.MAX_RECONNECT_RETRIES}) reached for MCP server '${this.serverName}'`,
      );
    }

    throw error;
  }

  private canSafelyReplay(): boolean {
    if (
      // It authorized one attempt; a repaired connection does not renew that.
      this.cliConfig?.getToolInvocationGuard?.() ||
      this.trust !== true ||
      this.cliConfig?.isTrustedFolder() !== true ||
      !this.annotations
    ) {
      return false;
    }

    if (
      this.annotations.readOnlyHint === true &&
      (this.annotations.destructiveHint === true ||
        this.annotations.idempotentHint === false)
    ) {
      return false;
    }

    return (
      this.annotations.idempotentHint === true ||
      this.annotations.readOnlyHint === true
    );
  }

  private shouldAttemptReconnect(
    error: unknown,
    failed?: McpCallConnection,
  ): boolean {
    if (isAbortError(error)) {
      return false;
    }

    if (failed) {
      // Reconnecting ends the calls other sessions have in progress on the
      // same connection, so one that still answers is left alone.
      if (isMcpServerReply(error, failed)) return false;
      if (failed.lost) return true;
    } else {
      // An executor-boundary guard authorizes one concrete invocation attempt.
      // A transport error is ambiguous: the MCP server may have applied the
      // side effect before its response was lost. Reusing the original allow
      // decision for an internal reconnect would turn one authorization into
      // multiple execution attempts. App calls only repair and never replay,
      // and neither does a pooled call here (see `canSafelyReplay`).
      if (!this.onAppResult && this.cliConfig?.getToolInvocationGuard?.()) {
        return false;
      }

      // An agent-scoped registry's clients never publish into the
      // process-global map, whose "never seen" DISCONNECTED default would
      // otherwise turn every ordinary tool error on a teammate-only server
      // into a reconnect.
      if (
        this.cliConfig?.getToolRegistry().mcpStatusIsolated !== true &&
        getMCPServerStatus(this.serverName) === MCPServerStatus.DISCONNECTED
      ) {
        return true;
      }
    }

    // Spec-pinned structural signal: HTTP 404 on the session POST means the
    // server no longer knows our `mcp-session-id`, regardless of the prose
    // it wrapped the 404 in — the patterns below only cover enumerated
    // phrasings (issue #9944).
    if (isMcpDeadSessionHttpError(error)) {
      return true;
    }

    const message = getErrorMessage(error);
    return MCP_CONNECTION_ERROR_PATTERNS.some((pattern) =>
      pattern.test(message),
    );
  }

  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    // A mode change during reconnect must not relax the original read check.
    if (this.retryCount === 0) {
      this.replayRequiresPlanRead = this.isPlanAuto();
    }
    if (
      this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName) &&
      !this.cliConfig.getBundledGeneratedUiStatus().enabled
    ) {
      throw new Error('Bundled Generated UI is unavailable for this session.');
    }
    // Use direct MCP client if available (supports progress notifications),
    // otherwise fall back to the @google/genai mcpToTool wrapper.
    if (this.mcpClient) {
      return this.executeWithDirectClient(signal, updateOutput);
    }
    if (this.onAppResult) {
      throw new Error('MCP App tool calls require a direct MCP client.');
    }
    return this.executeWithCallableTool(signal);
  }

  /**
   * Execute using the raw MCP SDK Client, which supports progress
   * notifications via the onprogress callback. This enables real-time
   * streaming of progress updates to the user during long-running
   * MCP tool calls (e.g., browser automation).
   */
  private async executeWithDirectClient(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      throw createToolCallAbortError();
    }

    // Create an AbortController for idle timeout
    const idleTimeoutController = new AbortController();
    const parentAbortController = new AbortController();
    const parentAbortRace = createParentAbortRace(signal, (reason) => {
      parentAbortController.abort(reason);
    });
    let idleTimeoutId: ReturnType<typeof setTimeout> | undefined;
    let idleTimeoutWon = false;

    // Combine the external signal with our idle timeout controller
    const combinedSignal = AbortSignal.any([
      parentAbortController.signal,
      idleTimeoutController.signal,
    ]);

    const resetIdleTimeout = () => {
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
      }
      if (this.mcpToolIdleTimeoutMs && this.mcpToolIdleTimeoutMs > 0) {
        const timer = setTimeout(() => {
          if (signal.aborted) {
            return;
          }
          idleTimeoutWon = true;
          const error = new Error(
            `MCP tool '${this.serverToolName}' on server '${this.serverName}' ` +
              `did not respond within ${this.mcpToolIdleTimeoutMs}ms idle timeout`,
          );
          error.name = 'AbortError';
          idleTimeoutController.abort(error);
        }, this.mcpToolIdleTimeoutMs);
        timer.unref();
        idleTimeoutId = timer;
      }
    };

    // Asked now: an entry keeps its client when it reconnects.
    const connection = this.pooledConnection();
    try {
      // Start the idle timeout
      resetIdleTimeout();

      const invocationContext = this.allowInvocationContext
        ? getInvocationContext()
        : undefined;
      const callPromise = this.mcpClient!.callTool(
        {
          name: this.serverToolName,
          arguments: this.params as Record<string, unknown>,
          ...(invocationContext
            ? {
                _meta: {
                  [INVOCATION_CONTEXT_META_KEY]: {
                    version: invocationContext.version,
                    sessionId: invocationContext.sessionId,
                    promptId: invocationContext.promptId,
                    ...(invocationContext.originatorClientId
                      ? {
                          originatorClientId:
                            invocationContext.originatorClientId,
                        }
                      : {}),
                  },
                },
              }
            : {}),
        },
        {
          onprogress: (progress) => {
            // Reset idle timeout on progress
            resetIdleTimeout();

            if (updateOutput && !this.onAppResult) {
              const progressData: McpToolProgressData = {
                type: 'mcp_tool_progress',
                progress: progress.progress,
                ...(progress.total != null && { total: progress.total }),
                ...(progress.message != null && { message: progress.message }),
              };
              updateOutput(progressData);
            }
          },
          timeout: this.mcpTimeout,
          signal: combinedSignal,
        },
      );
      const outcome = await Promise.race([
        callPromise,
        parentAbortRace.promise,
      ]);
      if (isParentAbortOutcome(outcome)) {
        throw outcome.reason;
      }
      const callToolResult = outcome;

      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
        idleTimeoutId = undefined;
      }

      if (this.onAppResult) {
        this.onAppResult(callToolResult);
        const summary = callToolResult.isError
          ? 'MCP App tool reported an error.'
          : 'MCP App tool completed.';
        return {
          llmContent: summary,
          returnDisplay: summary,
          ...(callToolResult.isError ? { isError: true } : {}),
        };
      }

      const result = await this.buildMcpToolResult(
        wrapMcpCallToolResultAsParts(this.serverToolName, callToolResult),
        signal,
      );
      if (result.isError) return result;

      const appDisplay = await this.loadMcpAppDisplay(
        callToolResult,
        result.returnDisplay,
        signal,
      );

      return appDisplay ? { ...result, returnDisplay: appDisplay } : result;
    } catch (error) {
      if (this.onAppResult) {
        if (signal.aborted) throw createToolCallAbortError();
        if (
          idleTimeoutWon ||
          isExecutionTimeoutFailure(error, this.serverName, signal, connection)
        ) {
          throw new StructuredToolError(
            'MCP App tool call timed out.',
            ToolErrorType.EXECUTION_TIMEOUT,
          );
        }
        // Repair the connection for later calls without replaying this attempt.
        if (this.shouldAttemptReconnect(error, connection)) {
          await this.attemptReconnect(connection);
        }
        throw new StructuredToolError(
          'MCP App tool call failed.',
          ToolErrorType.EXECUTION_FAILED,
        );
      }
      // `idleTimeoutWon` is our own client-side timer firing, so it is an
      // execution timeout regardless of what the transport thinks.
      if (
        idleTimeoutWon ||
        isExecutionTimeoutFailure(error, this.serverName, signal, connection)
      ) {
        throw new StructuredToolError(
          getErrorMessage(error),
          ToolErrorType.EXECUTION_TIMEOUT,
        );
      }
      return this.handleReconnectOnError(
        error,
        signal,
        updateOutput,
        connection,
      );
    } finally {
      // Clear the idle timeout in all cases
      if (idleTimeoutId) {
        clearTimeout(idleTimeoutId);
      }
      parentAbortRace.dispose();
    }
  }

  /**
   * `boundedAppLimit` plus the diagnostic the silent fallback otherwise
   * lacks: `mcpServers` carries no per-key schema, so a hand-edited
   * `"appResourceMaxBytes": "4194304"` reaches here untyped and would be
   * dropped without a trace while the limit warning names the key.
   */
  private appResourceLimit(
    value: number | null | undefined,
    fallback: number,
    min: number,
    max: number,
    key: 'appResourceMaxBytes' | 'appResourceTimeoutMs' | 'timeout',
  ): number {
    // `!= null`, not `!== undefined`, for every key routed through here:
    // `mcpServers` carries no per-key runtime validation, so a hand-written
    // `null` reaches this helper, and every other reader of those fields
    // treats null as unset -- production resolves the server timeout with
    // `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` and the pool fingerprint collapses
    // the two spellings. Warning on it would announce, on every App load, a
    // discard the rest of the codebase does not make.
    if (value != null && effectiveAppResourceTimeoutMs(value) === null) {
      debugLogger.warn(
        `Ignoring non-finite MCP App resource limit ${this.appLimitSettingRef(key)} (${typeof value === 'string' ? JSON.stringify(value) : String(value)}); falling back to ${fallback}`,
      );
    }
    return boundedAppLimit(value ?? undefined, fallback, min, max);
  }

  /**
   * Name the setting an operator must change, in the source that declares
   * the server: the `mcpServers.<name>.<key>` settings path is only valid
   * for settings-declared servers — configuration sources replace whole
   * server objects by precedence, so a partial same-named settings entry
   * would shadow an extension's or project's server rather than merge.
   */
  private appLimitSettingRef(
    key: 'appResourceMaxBytes' | 'appResourceTimeoutMs' | 'timeout',
  ): string {
    const extensionName = this.appResourceLimits?.extensionName;
    if (extensionName) {
      return `${key} for server '${this.serverName}' declared by extension '${extensionName}'`;
    }
    if (this.appResourceLimits?.scope === 'project') {
      return `${key} for server '${this.serverName}' declared in .mcp.json`;
    }
    return `mcpServers.${this.serverName}.${key}`;
  }

  private async loadMcpAppDisplay(
    toolResult: McpCallToolResult,
    fallbackText: string,
    signal: AbortSignal,
  ): Promise<McpAppResultDisplay | undefined> {
    if (!this.appResourceUri || !this.mcpClient?.readResource) return undefined;

    const configuredMaxBytes = this.appResourceLimits?.appResourceMaxBytes;
    const configuredTimeoutMs = this.appResourceLimits?.appResourceTimeoutMs;
    const maxBytes = this.appResourceLimit(
      configuredMaxBytes,
      MCP_APP_RESOURCE_MAX_BYTES_DEFAULT,
      1,
      MCP_APP_RESOURCE_MAX_BYTES_CEILING,
      'appResourceMaxBytes',
    );
    const defaultTimeoutMs = boundedAppLimit(
      this.mcpTimeout,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
      1,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
    );
    const timeoutMs = this.appResourceLimit(
      configuredTimeoutMs,
      defaultTimeoutMs,
      MCP_APP_RESOURCE_TIMEOUT_MIN_MS,
      MCP_APP_RESOURCE_TIMEOUT_MAX_MS,
      'appResourceTimeoutMs',
    );
    // Warn on a written-but-non-finite server `timeout` here, beside the two
    // sibling keys, rather than on the failure path: the operator must learn
    // the value was ignored on every load, not only when a read times out.
    // The returned number is deliberately unused -- `defaultTimeoutMs` above
    // owns the deadline and must stay on the already-defaulted `mcpTimeout`.
    //
    // A written `null` is read as unset for this key exactly as it is for the
    // two siblings -- the policy and its rationale live in
    // `appResourceLimit`, so this call is passed unguarded like they are.
    //
    // The fallback named is `timeoutMs`, the deadline this read is actually
    // given: an explicit `appResourceTimeoutMs` outranks the App resource
    // default, so naming the constant would point the operator at a number
    // the read never uses.
    this.appResourceLimit(
      this.appResourceLimits?.timeout,
      timeoutMs,
      1,
      MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS,
      'timeout',
    );
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    try {
      const resource = await this.mcpClient.readResource(
        { uri: this.appResourceUri },
        {
          timeout: timeoutMs,
          signal: AbortSignal.any([signal, timeoutSignal]),
        },
      );
      const content = resource.contents.find(
        (entry) => entry.uri === this.appResourceUri,
      );
      if (!content) {
        throw new Error(
          `resource ${this.appResourceUri} was not returned by the server`,
        );
      }
      if (content.mimeType !== MCP_APP_RESOURCE_MIME_TYPE) {
        throw new Error(
          `resource must return ${MCP_APP_RESOURCE_MIME_TYPE} for ${this.appResourceUri}`,
        );
      }
      const html =
        typeof content.text === 'string'
          ? content.text
          : typeof content.blob === 'string'
            ? Buffer.from(content.blob, 'base64').toString('utf8')
            : undefined;
      if (!html) throw new Error('resource did not return HTML content');
      const htmlBytes = Buffer.byteLength(html, 'utf8');
      if (htmlBytes > maxBytes) {
        throw new Error(
          `resource HTML is ${htmlBytes} bytes, exceeding the ${maxBytes} byte host limit (${this.appLimitSettingRef('appResourceMaxBytes')})`,
        );
      }

      const metadata = getMcpAppResourceMetadata(
        content._meta,
        this.appResourceUi,
      );
      return {
        type: 'mcp_app',
        ...(this.appResourceUri === BUNDLED_GENERATED_UI_URI &&
        this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName)
          ? { requiredFeature: 'generated-ui' as const }
          : {}),
        serverName: this.serverName,
        resourceUri: this.appResourceUri,
        html,
        toolResult,
        toolArguments: this.params,
        fallbackText,
        ...metadata,
      };
    } catch (error) {
      if (signal.aborted) return undefined;
      const cause = getErrorMessage(error);
      // Name the key that produced this deadline -- and, when that key is
      // already pinned at the App resource cap, the one that can go past it.
      //
      // Without an explicit `appResourceTimeoutMs` the deadline derives from
      // the server `timeout` through
      // `boundedAppLimit(mcpTimeout, DEFAULT, 1, DEFAULT)`, so a `timeout`
      // at or above DEFAULT yields exactly DEFAULT. Reporting only
      // `appResourceTimeoutMs` there hides both which key produced the limit
      // and why raising it changed nothing, and points at a key the operator
      // never set. Below DEFAULT the cap is not binding and raising
      // `timeout` does work, so naming the cap would only mislead.
      //
      // "Derived from `timeout`" is decided on the WRITTEN value, never on
      // `mcpTimeout`: that one is `timeout ?? MCP_DEFAULT_TIMEOUT_MSEC` and is
      // finite even when nothing was written. A written value that is not a
      // finite number (a hand-edited `"60000"` string -- `mcpServers` is not
      // validated at runtime) is ignored by `boundedAppLimit` too, so the
      // App resource default owns the deadline and is the key to name.
      const hasExplicitAppTimeout =
        effectiveAppResourceTimeoutMs(configuredTimeoutMs) !== null;
      const writtenServerTimeout = this.appResourceLimits?.timeout;
      const derivedFromServerTimeout =
        !hasExplicitAppTimeout &&
        effectiveAppResourceTimeoutMs(writtenServerTimeout) !== null;
      const capIsBinding =
        derivedFromServerTimeout &&
        defaultTimeoutMs === MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS;
      const timeoutRef = capIsBinding
        ? `${this.appLimitSettingRef('timeout')}, capped at ${MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS} ms; only appResourceTimeoutMs lifts that cap`
        : derivedFromServerTimeout
          ? this.appLimitSettingRef('timeout')
          : hasExplicitAppTimeout
            ? this.appLimitSettingRef('appResourceTimeoutMs')
            : `${this.appLimitSettingRef('appResourceTimeoutMs')} (default ${MCP_APP_RESOURCE_TIMEOUT_DEFAULT_MS} ms)`;
      const reason =
        timeoutSignal.aborted ||
        (error instanceof Error && error.name === 'TimeoutError') ||
        isMcpSdkRequestTimeout(error)
          ? `resource read timed out (limit: ${timeoutMs} ms; ${timeoutRef})`
          : cause;
      const warning = `Warning: MCP App '${this.appResourceUri}' from '${this.serverName}' could not be displayed: ${reason}`;
      // On the timeout branch `reason` replaces the underlying message, so
      // keep it on the log line; on the passthrough branch it is the same
      // string and appending it again would just duplicate it.
      debugLogger.warn(
        reason === cause ? warning : `${warning} (cause: ${cause})`,
      );
      return {
        type: 'mcp_app',
        ...(this.appResourceUri === BUNDLED_GENERATED_UI_URI &&
        this.cliConfig?.isBundledGeneratedUiServer?.(this.serverName)
          ? { requiredFeature: 'generated-ui' as const }
          : {}),
        serverName: this.serverName,
        resourceUri: this.appResourceUri,
        html: '',
        toolResult,
        toolArguments: this.params,
        fallbackText: [warning, fallbackText].filter(Boolean).join('\n\n'),
      };
    }
  }

  /**
   * Fallback: execute using the @google/genai CallableTool wrapper.
   * This path does NOT support progress notifications.
   */
  private async executeWithCallableTool(
    signal: AbortSignal,
  ): Promise<ToolResult> {
    if (signal.aborted) {
      throw createToolCallAbortError();
    }

    const functionCalls: FunctionCall[] = [
      {
        name: this.serverToolName,
        args: this.params,
      },
    ];
    const parentAbortRace = createParentAbortRace(signal);

    // Race MCP tool call with abort signal to respect cancellation
    try {
      const callPromise = this.mcpTool.callTool(functionCalls);
      const outcome = await Promise.race([
        callPromise,
        parentAbortRace.promise,
      ]);
      if (isParentAbortOutcome(outcome)) {
        throw outcome.reason;
      }
      return await this.buildMcpToolResult(outcome, signal);
    } catch (error) {
      if (isExecutionTimeoutFailure(error, this.serverName, signal)) {
        throw new StructuredToolError(
          getErrorMessage(error),
          ToolErrorType.EXECUTION_TIMEOUT,
        );
      }
      return this.handleReconnectOnError(error, signal);
    } finally {
      parentAbortRace.dispose();
    }
  }

  private async buildMcpToolResult(
    rawResponseParts: Part[],
    signal: AbortSignal,
  ) {
    const functionResponse = rawResponseParts[0]?.functionResponse;
    const response = functionResponse?.response;
    // The SDK nests the entire CallToolResult under error on failure.
    const error = response?.['error'] as typeof response;
    const isError =
      error?.['isError'] === true || error?.['isError'] === 'true';
    const parts =
      isError && functionResponse
        ? [
            {
              functionResponse: {
                ...functionResponse,
                response: { content: [], ...error, ...response },
              },
            },
          ]
        : rawResponseParts;
    const boundedParts = await this.boundImages(parts, signal);
    const structuredContent =
      boundedParts[0]?.functionResponse?.response?.['structuredContent'];
    const structuredText = JSON.stringify(structuredContent);
    const transformedParts = await this.clampInlineMedia(
      transformMcpContentToParts(
        boundedParts,
        structuredText,
        structuredContent,
      ),
    );
    const truncated = await this.truncateTextParts(transformedParts);

    return {
      llmContent: truncated.parts,
      ...(getCurrentToolCallSource()?.kind === 'code_mode' &&
        !isError &&
        structuredText !== undefined && {
          codeModeData: truncated.parts.some(
            (part) => part.text === structuredText,
          )
            ? { structuredContent }
            : { structuredContent: undefined, truncated: true as const },
        }),
      rawOutputSize: measureToolOutput(transformedParts, this.cliConfig),
      returnDisplay: getDisplayFromPartsWithPersistedOutput(
        isError ? truncated.parts : transformedParts,
        truncated.persistedOutputFiles,
      ),
      persistedOutputFiles: truncated.persistedOutputFiles,
      ...(isError ? { isError: true } : {}),
    };
  }

  private boundImages(
    rawResponseParts: Part[],
    signal: AbortSignal,
  ): Promise<Part[]> {
    return boundMcpImageBlocks(
      rawResponseParts,
      signal,
      `${this.serverName}/${this.serverToolName}`,
    );
  }

  private async clampInlineMedia(parts: Part[]): Promise<Part[]> {
    return clampMcpInlineMedia(parts, await this.isOmniMediaDeliveryActive());
  }

  /**
   * Whether the omni funnel (`processToolResultOmniMedia`) takes over this
   * result's image, audio and video parts. It uploads by reference under its
   * own ceilings and bounds any part it keeps inline, so the inline clamp must
   * not pre-empt it. `isOmniEnabled()` runs first so non-omni sessions skip
   * the dynamic import, as in `fileUtils`.
   */
  private async isOmniMediaDeliveryActive(): Promise<boolean> {
    if (!this.cliConfig?.isOmniEnabled?.()) return false;
    const omni = await this.cliConfig.loadOmniMediaReader();
    return omni.isOmniDeliveryActive(this.cliConfig);
  }

  /**
   * Truncates text parts in the transformed result if they exceed the
   * configured threshold. Non-text parts (images, audio, etc.) are preserved.
   */
  private async truncateTextParts(parts: Part[]): Promise<{
    parts: Part[];
    persistedOutputFiles?: string[];
  }> {
    if (!this.cliConfig) {
      return { parts };
    }

    const result: Part[] = [];
    const persistedOutputFiles: string[] = [];
    let persistenceAttempted = false;
    for (const part of parts) {
      if (part.text && !part.inlineData) {
        const truncated = await truncateToolOutput(
          this.cliConfig,
          this.registeredToolName,
          part.text,
          // Per-tool char budget; mirrors DiscoveredMCPTool.maxOutputChars
          // (10x the global default, since MCP servers return large structured
          // output). char-only (lines: Infinity) so the global line cap can't
          // undercut the 500k char budget — many short lines (structured JSON,
          // tables) would otherwise truncate while chars remain. Consistent
          // with the shell tool's in-tool truncation.
          {
            layer: 'producer',
            source: 'per_tool',
            threshold: 500_000,
            previewChars: 2000,
            lines: Number.POSITIVE_INFINITY,
          },
        );
        result.push({ text: truncated.content });
        persistenceAttempted ||= truncated.content !== part.text;
        if (truncated.outputFile) {
          persistedOutputFiles.push(truncated.outputFile);
        }
      } else {
        result.push(part);
      }
    }
    return {
      parts: result,
      ...(persistenceAttempted ? { persistedOutputFiles } : {}),
    };
  }

  getDescription(): string {
    return safeJsonStringify(this.params);
  }
}

/**
 * A truncated alias keeps 28 characters up front. Require a preserved server
 * boundary: internal `__` or a trailing `_` can imitate its separator.
 * Different keys can still share this spelling; grants use the registry guard.
 */
function legacyReductionVouchesForServer(serverName: string): boolean {
  const serverPrefixLength = 'mcp__'.length + serverName.length;
  if (
    serverPrefixLength + 2 > LEGACY_REDUCTION_HEAD_LENGTH &&
    serverPrefixLength !== LEGACY_REDUCTION_HEAD_LENGTH
  ) {
    return false;
  }
  const legacyServerKey = generateLegacyMcpToolName(serverName);
  return !legacyServerKey.includes('__') && !legacyServerKey.endsWith('_');
}

export class DiscoveredMCPTool extends BaseDeclarativeTool<
  ToolParams,
  ToolResult
> {
  // MCP servers often return large structured payloads; allow 10x the global
  // budget (mirrors Claude Code's MCP `maxResultSizeChars`) before the
  // scheduler offloads. truncateTextParts uses the same ceiling per text part.
  override get maxOutputChars(): number {
    return 500_000;
  }

  /**
   * Raw identity first; keep truncated legacy aliases only with a preserved
   * server boundary. The registry checks grants for competing claimants.
   */
  get permissionAliases(): readonly string[] {
    const rawLength = `mcp__${this.serverName}__${this.serverToolName}`.length;
    return this.disabledToolAliases.filter(
      (alias) =>
        alias.length === rawLength ||
        legacyReductionVouchesForServer(this.serverName),
    );
  }

  /**
   * Disabled entries retain ungated spellings: withholding a lossy alias
   * would re-enable a previously disabled tool. Over-matching fails closed.
   */
  get disabledToolAliases(): readonly string[] {
    const rawName = `mcp__${this.serverName}__${this.serverToolName}`;
    const legacyName = generateLegacyMcpToolName(rawName);
    return [
      ...(rawName === this.name ? [] : [rawName]),
      ...(legacyName === this.name || legacyName === rawName
        ? []
        : [legacyName]),
    ];
  }

  constructor(
    private readonly mcpTool: CallableTool,
    readonly serverName: string,
    readonly serverToolName: string,
    description: string,
    override readonly parameterSchema: unknown,
    readonly trust?: boolean,
    nameOverride?: string,
    private readonly cliConfig?: Config,
    private readonly mcpClient?: McpDirectClient,
    private readonly mcpTimeout?: number,
    private readonly mcpToolIdleTimeoutMs?: number,
    readonly annotations?: McpToolAnnotations,
    alwaysLoad = false,
    private readonly allowInvocationContext: boolean = false,
    readonly appResourceUri?: string,
    readonly appResourceUi?: Record<string, unknown>,
    readonly appResourceLimits?: McpAppResourceLimits,
    readonly appVisibility?: readonly string[],
    readonly codeModeOutputSchema?: unknown,
  ) {
    super(
      nameOverride ??
        generateValidName(`mcp__${serverName}__${serverToolName}`),
      `${serverToolName} (${serverName} MCP Server)`,
      description,
      annotations?.readOnlyHint === true ? Kind.Read : Kind.Other,
      parameterSchema,
      true, // isOutputMarkdown
      true, // canUpdateOutput — enables streaming progress for MCP tools
      true, // shouldDefer — MCP tools use ToolSearch + ToolCall to keep the
      //   initial tool-declaration list small when many MCP servers are attached.
      alwaysLoad,
      // searchHint: server name boosts fuzzy matching when the user references
      // the server in their query ("send a slack message").
      `mcp ${serverName}`,
    );
  }

  /**
   * AUTO-mode classifier projection.
   *
   * Forwards the server name, the server-side tool name, the server's
   * self-reported annotations, and a bounded copy of the arguments (see
   * `mcp-classifier-input.ts` for the caps). Without the arguments the
   * classifier can only see the tool name, cannot apply its
   * data-exfiltration or external-write rules, and — being told to err on
   * the side of blocking — rejects most MCP calls outright, which pushes
   * users toward blanket `mcp__server` allow rules that skip the
   * classifier entirely.
   *
   * The arguments are the agent's own output (already sent to the model
   * provider as a function call), so forwarding them to a classifier on
   * the same model configuration is not a new disclosure. Deployments that
   * route the classifier elsewhere can opt out with
   * `permissions.autoMode.mcp.forwardArguments: false`, which restores the
   * name-only projection.
   */
  override toAutoClassifierInput(
    params: ToolParams,
  ): Record<string, unknown> | string {
    if (
      this.cliConfig?.getAutoModeSettings?.()?.mcp?.forwardArguments === false
    ) {
      return '';
    }
    return buildMcpClassifierInput({
      serverName: this.serverName,
      serverToolName: this.serverToolName,
      annotations: this.annotations,
      params,
    });
  }

  asFullyQualifiedTool(): DiscoveredMCPTool {
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      this.trust,
      generateValidName(`mcp__${this.serverName}__${this.serverToolName}`),
      this.cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
      this.codeModeOutputSchema,
    );
  }

  withAppResourceUi(
    appResourceUi: Record<string, unknown> | undefined,
  ): DiscoveredMCPTool {
    if (appResourceUi === this.appResourceUi) return this;
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      this.trust,
      this.name,
      this.cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
      this.codeModeOutputSchema,
    );
  }

  /**
   * Return a clone of this tool with a different `trust` value while
   * keeping every other field (including the shared underlying
   * `CallableTool` / MCP transport) identical.
   *
   * Kept as the trust-only convenience used by non-pool callers. Pooled
   * session views use `withSessionConfig` because eager loading can differ
   * between sessions too.
   */
  withTrust(trust: boolean | undefined): DiscoveredMCPTool {
    return this.withSessionConfig(trust, this.alwaysLoad);
  }

  /**
   * Return a per-session projection of metadata that does not belong to the
   * shared MCP transport snapshot. Trust, eager loading, and the runtime
   * Config belong to the session, without changing the canonical tool.
   */
  withSessionConfig(
    trust: boolean | undefined,
    alwaysLoad: boolean,
    cliConfig: Config | undefined = this.cliConfig,
  ): DiscoveredMCPTool {
    if (
      trust === this.trust &&
      alwaysLoad === this.alwaysLoad &&
      cliConfig === this.cliConfig
    )
      return this;
    return new DiscoveredMCPTool(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.description,
      this.parameterSchema,
      trust,
      // Preserve the original name (do NOT re-call generateValidName)
      // — equal-by-name is the registry's deduplication key, and a
      // different name would race-register two tools in the same
      // session.
      this.name,
      cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      alwaysLoad,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      this.appResourceLimits,
      this.appVisibility,
      this.codeModeOutputSchema,
    );
  }

  get isAppVisible(): boolean {
    return (
      this.appVisibility === undefined || this.appVisibility.includes('app')
    );
  }

  get isModelVisible(): boolean {
    return (
      this.appVisibility === undefined || this.appVisibility.includes('model')
    );
  }

  buildForApp(
    params: ToolParams,
    onResult: (result: McpAppToolResult) => void,
    cliConfig: Config | undefined = this.cliConfig,
  ): ToolInvocation<ToolParams, ToolResult> {
    const validationError = this.validateToolParams(params);
    if (validationError) throw new Error(validationError);
    return this.createInvocation(params, onResult, cliConfig);
  }

  protected createInvocation(
    params: ToolParams,
    onAppResult?: (result: McpAppToolResult) => void,
    cliConfig: Config | undefined = this.cliConfig,
  ): ToolInvocation<ToolParams, ToolResult> {
    return new DiscoveredMCPToolInvocation(
      this.mcpTool,
      this.serverName,
      this.serverToolName,
      this.displayName,
      this.name,
      this.permissionAliases,
      this.trust,
      params,
      cliConfig,
      this.mcpClient,
      this.mcpTimeout,
      this.mcpToolIdleTimeoutMs,
      this.annotations,
      this.allowInvocationContext,
      this.appResourceUri,
      this.appResourceUi,
      0,
      this.appResourceLimits,
      onAppResult,
    );
  }
}

function getMcpAppResourceMetadata(
  meta: Record<string, unknown> | undefined,
  listingUi?: Record<string, unknown>,
): {
  csp?: McpAppResourceCsp;
  permissions?: McpAppResourcePermissions;
} {
  const ui = getRecord(meta?.['ui']) ?? listingUi;
  const rawCsp = getRecord(ui?.['csp']);
  const rawPermissions = getRecord(ui?.['permissions']);
  const csp = rawCsp
    ? {
        ...readStringArray(rawCsp, 'connectDomains'),
        ...readStringArray(rawCsp, 'resourceDomains'),
        ...readStringArray(rawCsp, 'frameDomains'),
        ...readStringArray(rawCsp, 'baseUriDomains'),
      }
    : undefined;
  const permissions = rawPermissions
    ? Object.fromEntries(
        ['camera', 'microphone', 'geolocation', 'clipboardWrite']
          .filter((key) => getRecord(rawPermissions[key]))
          .map((key) => [key, {}]),
      )
    : undefined;
  return {
    ...(csp && Object.keys(csp).length > 0 ? { csp } : {}),
    ...(permissions && Object.keys(permissions).length > 0
      ? { permissions: permissions as McpAppResourcePermissions }
      : {}),
  };
}

function getRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringArray(
  value: Record<string, unknown>,
  key: keyof McpAppResourceCsp,
): Partial<McpAppResourceCsp> {
  const entry = value[key];
  return Array.isArray(entry) && entry.every((item) => typeof item === 'string')
    ? { [key]: entry }
    : {};
}

/**
 * Wraps a raw MCP CallToolResult into the Part[] format that the
 * existing transform/display functions expect. This bridges the gap
 * between the raw MCP SDK response and the @google/genai Part format.
 */
function wrapMcpCallToolResultAsParts(
  toolName: string,
  result: {
    content?: Array<{ [key: string]: unknown }>;
    isError?: boolean;
  },
): Part[] {
  const response = result.isError ? { error: result } : result;
  return [
    {
      functionResponse: {
        name: toolName,
        response,
      },
    },
  ];
}

function transformTextBlock(block: McpTextBlock): Part {
  return { text: block.text };
}

function transformImageAudioBlock(
  block: McpMediaBlock,
  toolName: string,
): Part[] {
  return [
    {
      text: `[Tool '${toolName}' provided the following ${
        block.type
      } data with mime-type: ${block.mimeType}]`,
    },
    {
      inlineData: {
        mimeType: block.mimeType,
        data: block.data,
      },
    },
  ];
}

/**
 * Shrink oversized images in an MCP result to the same visual budget
 * `read_file` applies, before the result is rendered into parts, so each
 * envelope names the mime the model actually receives.
 *
 * Admission and the resulting mime come from the bytes, not the server's
 * label, which MCP makes optional and servers get wrong: an image block or
 * resource blob whose magic bytes say JPEG, PNG or WebP is bounded, and one
 * that already fits keeps its bytes but takes the sniffed mime. Anything
 * else, including formats the renderer cannot output, never reaches it.
 * `subject` names the server and tool in renderer errors, since these bytes
 * have no file path.
 */
async function boundMcpImageBlocks(
  rawResponseParts: Part[],
  signal: AbortSignal,
  subject: string,
): Promise<Part[]> {
  const funcResponse = rawResponseParts?.[0]?.functionResponse;
  const content = funcResponse?.response?.['content'];
  if (!funcResponse || !Array.isArray(content)) return rawResponseParts;

  const inlineByteCeiling = getMaxInlineMediaBytes();
  let changed = false;
  const boundedContent: McpContentBlock[] = [];
  // Sequential on purpose: one image in the renderer at a time.
  for (const block of content as McpContentBlock[]) {
    const media =
      block.type === 'image'
        ? { data: block.data, mimeType: block.mimeType }
        : block.type === 'resource' && block.resource?.blob
          ? { data: block.resource.blob, mimeType: block.resource.mimeType }
          : undefined;
    // 16 base64 characters decode to the 12 bytes the sniffer needs.
    const sniffedMime =
      typeof media?.data === 'string'
        ? sniffBoundableImageMime(
            Buffer.from(media.data.slice(0, 16), 'base64'),
          )
        : null;
    if (!media || !sniffedMime) {
      boundedContent.push(block);
      continue;
    }
    let bounded: { data: string; mimeType: string } | undefined;
    try {
      const view = await boundImageBuffer(
        Buffer.from(media.data, 'base64'),
        `${subject} ${sniffedMime}`,
        signal,
        inlineByteCeiling,
      );
      bounded = view
        ? { data: view.bytes.toString('base64'), mimeType: view.mimeType }
        : { data: media.data, mimeType: sniffedMime };
    } catch (error) {
      if (!(error instanceof ImageViewError)) {
        throw error;
      }
      const message = `Unable to bound MCP image from ${subject} (${media.mimeType}): ${getErrorMessage(error)}`;
      // A missing renderer fails every image of every call, so surface it.
      if (error.code === 'renderer_unavailable') {
        debugLogger.warn(message);
      } else {
        debugLogger.debug(message);
      }
    }
    // Unconfirmed bytes keep the server's label.
    if (
      !bounded ||
      (bounded.data === media.data && bounded.mimeType === media.mimeType)
    ) {
      boundedContent.push(block);
      continue;
    }
    changed = true;
    boundedContent.push(
      block.type === 'resource'
        ? {
            ...block,
            resource: {
              ...block.resource,
              blob: bounded.data,
              mimeType: bounded.mimeType,
            },
          }
        : { ...block, ...bounded },
    );
  }
  if (!changed) return rawResponseParts;
  return [
    {
      ...rawResponseParts[0],
      functionResponse: {
        ...funcResponse,
        response: { ...funcResponse.response, content: boundedContent },
      },
    },
    ...rawResponseParts.slice(1),
  ];
}

/**
 * Replace inline media over the inline limit with a text placeholder: images
 * the renderer could not bring under it, and audio or other blobs, which
 * `read_file` likewise refuses above the limit. Under omni delivery image,
 * audio and video parts are left to the funnel, which uploads them by
 * reference or clamps what it keeps inline.
 */
function clampMcpInlineMedia(
  parts: Part[],
  omniDeliveryActive: boolean,
): Part[] {
  const inlineByteCeiling = getMaxInlineMediaBytes();
  return parts.map((part) => {
    const mimeType = part.inlineData?.mimeType;
    if (
      !part.inlineData ||
      (omniDeliveryActive && /^(image|audio|video)\//.test(mimeType ?? ''))
    ) {
      return part;
    }
    return clampInlineMediaPart(
      part,
      inlineByteCeiling,
      TOOL_RESULT_MEDIA_REMEDY,
    );
  });
}

function transformResourceBlock(
  block: McpResourceBlock,
  toolName: string,
): Part | Part[] | null {
  const resource = block.resource;
  if (resource?.text) {
    return { text: resource.text };
  }
  if (resource?.blob) {
    const mimeType = resource.mimeType || 'application/octet-stream';
    return [
      {
        text: `[Tool '${toolName}' provided the following embedded resource with mime-type: ${mimeType}]`,
      },
      {
        inlineData: {
          mimeType,
          data: resource.blob,
        },
      },
    ];
  }
  return null;
}

function transformResourceLinkBlock(block: McpResourceLinkBlock): Part {
  return {
    text: `Resource Link: ${block.title || block.name} at ${block.uri}`,
  };
}

// Compatibility JSON can expand to ~6x under escaping; cap parsing far above
// the 500k producer budget so a multi-megabyte block cannot block the event
// loop before truncation runs.
const MAX_STRUCTURED_MATCH_TEXT_LENGTH = 4_000_000;

function isStructuredContentMatch(
  text: string,
  structuredContent: unknown,
  structuredText: string | undefined,
): boolean {
  if (structuredText === undefined) return false;
  if (text === structuredText) return true;
  if (
    text.length > MAX_STRUCTURED_MATCH_TEXT_LENGTH ||
    structuredContent === null ||
    typeof structuredContent !== 'object'
  ) {
    return false;
  }
  try {
    return isDeepStrictEqual(JSON.parse(text), structuredContent);
  } catch {
    return false;
  }
}

/**
 * Transforms the raw MCP content blocks from the SDK response into a
 * standard GenAI Part array.
 * @param sdkResponse The raw Part[] array from `mcpTool.callTool()`.
 * @returns A clean Part[] array ready for the scheduler.
 */
function transformMcpContentToParts(
  sdkResponse: Part[],
  structuredText: string | undefined,
  structuredContent: unknown,
): Part[] {
  const funcResponse = sdkResponse?.[0]?.functionResponse;
  const mcpContent = funcResponse?.response?.['content'] as McpContentBlock[];
  const toolName = funcResponse?.name || 'unknown tool';
  // Structured MCP output can contain required follow-up arguments (for
  // example CUA snapshot IDs and element tokens) absent from the text summary.
  // Preserve it for both ordinary tool turns and nested exec calls.
  const structuredParts: Part[] =
    structuredText !== undefined ? [{ text: structuredText }] : [];

  if (!Array.isArray(mcpContent)) {
    return structuredParts.length
      ? structuredParts
      : [{ text: '[Error: Could not parse tool response]' }];
  }

  const transformed = mcpContent.flatMap(
    (block: McpContentBlock): Part | Part[] | null => {
      switch (block.type) {
        case 'text':
          return transformTextBlock(block);
        case 'image':
        case 'audio':
          return transformImageAudioBlock(block, toolName);
        case 'resource':
          return transformResourceBlock(block, toolName);
        case 'resource_link':
          return transformResourceLinkBlock(block);
        default:
          return null;
      }
    },
  );

  const contentParts = transformed.filter(
    (part): part is Part => part !== null,
  );
  // Servers may already provide the compatibility JSON block recommended by
  // MCP. Keep the canonical compact JSON as the survivor so truncation and
  // code-mode projection measure and match the same text.
  const dedupedContentParts = contentParts.filter(
    (part) =>
      part.text === undefined ||
      !isStructuredContentMatch(part.text, structuredContent, structuredText),
  );
  return [...structuredParts, ...dedupedContentParts];
}

/**
 * Builds a human-readable display string from transformed Part[].
 * Text parts are shown directly; inline data is summarized by mime type.
 */
function getDisplayFromParts(parts: Part[]): string {
  if (parts.length === 0) {
    return '';
  }

  const displayParts: string[] = [];
  for (const part of parts) {
    if (part.text !== undefined) {
      displayParts.push(part.text);
    } else if (part.inlineData) {
      displayParts.push(`[${part.inlineData.mimeType}]`);
    }
  }

  return displayParts.join('\n');
}

function getDisplayFromPartsWithPersistedOutput(
  parts: Part[],
  persistedOutputFiles: string[] | undefined,
): string {
  const display = getDisplayFromParts(parts);
  if (!persistedOutputFiles?.length) return display;

  const paths = persistedOutputFiles.map((file) => `- ${file}`).join('\n');
  return `${display}\nOutput too long and was saved to:\n${paths}`;
}

/** Visible for testing */
export function generateValidName(name: string) {
  return normalizeToolNameForProvider(name);
}

const BUNDLED_GENERATED_UI_CALLABLE_STUB: CallableTool = {
  tool: async () => ({
    functionDeclarations: [
      {
        name: BUNDLED_GENERATED_UI_TOOL,
        description: BUNDLED_GENERATED_UI_TOOL_DESCRIPTION,
        parametersJsonSchema: BUNDLED_GENERATED_UI_TOOL_PARAMETERS_JSON_SCHEMA,
      },
    ],
  }),
  callTool: async () => {
    throw new Error('Bundled Generated UI requires a direct MCP client.');
  },
};

export function createBundledGeneratedUiTool(
  cliConfig: Config,
  serverConfig: MCPServerConfig,
  mcpClient: McpDirectClient,
): DiscoveredMCPTool | undefined {
  const excluded = coerceMcpFilterEntries(serverConfig.excludeTools);
  if (excluded.includes(BUNDLED_GENERATED_UI_TOOL)) {
    return undefined;
  }
  if (serverConfig.includeTools != null) {
    const included = coerceMcpFilterEntries(serverConfig.includeTools).map(
      normalizeMcpIncludeEntry,
    );
    if (!included.includes(BUNDLED_GENERATED_UI_TOOL)) {
      return undefined;
    }
  }
  return new DiscoveredMCPTool(
    BUNDLED_GENERATED_UI_CALLABLE_STUB,
    BUNDLED_GENERATED_UI_SERVER,
    BUNDLED_GENERATED_UI_TOOL,
    BUNDLED_GENERATED_UI_TOOL_DESCRIPTION,
    BUNDLED_GENERATED_UI_TOOL_PARAMETERS_JSON_SCHEMA,
    serverConfig.trust,
    undefined,
    cliConfig,
    mcpClient,
    serverConfig.timeout,
    cliConfig.getMcpToolIdleTimeoutMs?.(),
    BUNDLED_GENERATED_UI_TOOL_ANNOTATIONS,
    serverConfig.alwaysLoadTools === true,
    Boolean(serverConfig.command),
    BUNDLED_GENERATED_UI_URI,
    BUNDLED_GENERATED_UI_APP_RESOURCE_UI,
    {
      appResourceMaxBytes: serverConfig.appResourceMaxBytes,
      appResourceTimeoutMs: serverConfig.appResourceTimeoutMs,
      timeout: serverConfig.timeout,
      extensionName: serverConfig.extensionName,
      scope: serverConfig.scope,
    },
    BUNDLED_GENERATED_UI_APP_VISIBILITY,
    undefined,
  );
}
