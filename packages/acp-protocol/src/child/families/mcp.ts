/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CHILD_NOTIFICATIONS,
  MCP_APP_METHODS,
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '../methods.js';
import type {
  STATUS_SCHEMA_VERSION,
  ServeStatusCell,
} from './context-status.js';
import { isMcpEndpointId } from '../mcp-endpoint.js';

/**
 * A refusal has its reason in `data.errorKind` and, except for an MCP App, the
 * server in `data.serverName`. A server that is not configured is refused with
 * `-32004` and `mcp_server_not_found`, except by the requests that read or
 * remove.
 */
export interface McpRequests {
  [SERVE_STATUS_EXT_METHODS.workspaceMcp]: {
    params: {
      cwd: string;
      /** The logins, by `oauthAttemptId`, that the daemon waits for. */
      oauthAttemptIds?: string[];
    };
    result: WorkspaceMcpResult & {
      /** For the ids of the request that the child still knows. */
      oauthOutcomes?: WorkspaceMcpOAuthOutcome[];
    };
  };
  /** A server that is not configured has an entry in `errors`. */
  [SERVE_STATUS_EXT_METHODS.workspaceMcpTools]: {
    params: { cwd: string; serverName: string };
    result: WorkspaceMcpToolsResult;
  };
  /** A server that is not configured has an entry in `errors`. */
  [SERVE_STATUS_EXT_METHODS.workspaceMcpResources]: {
    params: { cwd: string; serverName: string };
    result: WorkspaceMcpResourcesResult;
  };
  /**
   * Connects the servers in the settings without a session. The answer does
   * not wait for them; the status says how far it is.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpInitialize]: {
    params: { cwd: string };
    result: {
      /** False when that has been done or cannot be done. */
      accepted: boolean;
    };
  };
  /**
   * Reads the servers in the settings again, for the live sessions too. The
   * answer does not wait for it either.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpReload]: {
    params: WorkspaceMcpReloadParams;
    result: { accepted: boolean };
  };
  /**
   * Refused with `-32099` and `mcp_restart_failed` when the server is not
   * connected afterwards; `data.mcpStatus` may say what it is instead.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpRestart]: {
    params: WorkspaceMcpRestartParams;
    result: WorkspaceMcpRestartChildResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpManage]: {
    params: WorkspaceMcpManageParams;
    result: WorkspaceMcpManageResult;
  };
  /**
   * Adds a server to the live sessions and to those that start later, until
   * the child ends. Refused with `-32099` and `invalid_config`,
   * `mcp_server_spawn_failed` or `mcp_budget_would_exceed`.
   */
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeAdd]: {
    params: RuntimeMcpServerAddParams;
    result: RuntimeMcpServerAddResult;
  };
  [SERVE_CONTROL_EXT_METHODS.workspaceMcpRuntimeRemove]: {
    params: RuntimeMcpServerRemoveParams;
    result: RuntimeMcpServerRemoveResult;
  };
  /** The same for one live session. */
  [SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeAdd]: {
    params: RuntimeMcpServerAddParams & SessionRuntimeMcpServerParams;
    result: RuntimeMcpServerAddResult;
  };
  [SERVE_CONTROL_EXT_METHODS.sessionMcpRuntimeRemove]: {
    params: RuntimeMcpServerRemoveParams & SessionRuntimeMcpServerParams;
    result: RuntimeMcpServerRemoveResult;
  };
  /**
   * Runs a tool for an MCP App, the page that a server's tool shows in the
   * client. The user is asked for permission as for a call by the model.
   * Refused with `-32602` and `mcp_app_call_duplicate`,
   * `mcp_app_resource_unavailable` or `mcp_app_tool_unavailable`.
   */
  [MCP_APP_METHODS.call]: {
    params: { sessionId: string; callId: string } & BridgeMcpAppToolCall;
    result: BridgeMcpAppToolResult;
  };
  /** The call then fails. Nothing happens when there is no such call. */
  [MCP_APP_METHODS.cancel]: {
    params: { sessionId: string; callId: string };
    result: Record<string, never>;
  };
}

/** What the child asks of the daemon. */
export interface McpRequestsToDaemon {
  /**
   * Passes a message on to a server that a client of the daemon hosts, which
   * is one that was added with `CLIENT_MCP_OVER_WS_CONFIG_FLAG`.
   */
  [SERVE_CONTROL_EXT_METHODS.clientMcpMessage]: {
    params: ClientMcpMessageParams;
    result: ClientMcpMessageResult;
  };
}

export interface McpNotifications {
  /** The session's servers, or what the session may use of them, changed. */
  [CHILD_NOTIFICATIONS.mcpChanged]: { params: { sessionId: string } };
  /** Sent to every session that the budget is for. */
  [CHILD_NOTIFICATIONS.mcpBudgetEvent]: {
    params: {
      v: 1;
      sessionId: string;
      /** Absent when the session has a budget of its own. */
      scope?: 'workspace';
    } & McpBudgetEvent;
  };
}

export type ServeMcpDiscoveryState =
  | 'not_started'
  | 'in_progress'
  | 'completed';

export type ServeMcpServerRuntimeStatus =
  | 'connected'
  | 'connecting'
  | 'disconnected';

export type ServeMcpTransport =
  | 'stdio'
  | 'sse'
  | 'http'
  | 'websocket'
  | 'sdk'
  | 'unknown';

export type ServeMcpTransportState = 'live' | 'standby';

export interface ServeWorkspaceMcpServerStatus extends ServeStatusCell {
  kind: 'mcp_server';
  name: string;
  mcpStatus?: ServeMcpServerRuntimeStatus;
  /**
   * Whether a connected server currently holds a live backing transport
   * (`'live'`) or is a lazily registered bundled declaration with no running
   * subprocess (`'standby'`). Present on new daemons whenever `mcpStatus` is
   * `'connected'`; absent on older daemons or when not connected.
   */
  transportState?: ServeMcpTransportState;
  /** Connection status for the configured endpoint when it differs from the name-wide row. */
  configuredEndpointStatus?: Pick<
    ServeWorkspaceMcpServerStatus,
    'status' | 'mcpStatus' | 'transportState' | 'requiresAuth'
  >;
  transport: ServeMcpTransport;
  disabled: boolean;
  hasOAuthTokens?: boolean;
  requiresAuth?: boolean;
  approvalState?: 'pending' | 'rejected';
  authenticationState?: 'pending' | 'succeeded' | 'failed';
  authenticationError?: string;
  source?: 'user' | 'project' | 'extension';
  configOrigin?:
    | 'user_settings'
    | 'workspace_settings'
    | 'project_mcp_json'
    | 'system_settings'
    | 'extension'
    | 'runtime'
    | 'bundled';
  removable?: boolean;
  config?: {
    command?: string;
    args?: string[];
    httpUrl?: string;
    url?: string;
    cwd?: string;
  };
  description?: string;
  extensionName?: string;
  /**
   * Count of MCP resources (`resources/list`) this server advertises,
   * from the workspace `ResourceRegistry`. Rides the existing status
   * payload so dashboards can show a "Resources: N" line and gate a
   * resource-browser affordance without a separate fetch. Absent on
   * older daemons; present (including `0`) on newer daemons for
   * non-disabled servers. The full list is fetched lazily via
   * `qwen/status/workspace/mcp/resources`.
   */
  resourceCount?: number;
  /**
   * Count of MCP prompts (`prompts/list`) this server advertises, from
   * the workspace `PromptRegistry`. Inline-only (there is no prompt
   * drill-down endpoint — prompts surface as slash commands), so this
   * count is the sole signal a dashboard has. Absent on older daemons;
   * present (including `0`) on newer daemons for non-disabled servers.
   */
  promptCount?: number;
  /**
   * Why this server is not live, when known. Distinguishes
   * operator-disabled (`disabled: true` from `disabledMcpServers`
   * config) from The budget feature budget-refused (`status: 'error', errorKind:
   * 'budget_exhausted'`). Operators dashboarding the workspace
   * shouldn't have to cross-reference the `errors[]` or `budgets[]`
   * arrays to render a per-server row correctly.
   */
  disabledReason?: 'config' | 'budget';
  /**
   * Pool-mode workspaces can hold multiple
   * `PoolEntry` instances under the same `name` when sessions inject
   * different fingerprints (e.g. per-session OAuth headers). Absent on
   * older daemons and on daemons with `QWEN_SERVE_NO_MCP_POOL=1`;
   * present (≥1) when the pool advertises `mcp_workspace_pool`.
   * Operators use this to render an "N entries" badge or drill into
   * `entrySummary` for the per-entry breakdown.
   */
  entryCount?: number;
  /**
   * Per-entry breakdown for multi-entry server
   * names. `entryIndex` is a stable opaque integer assigned at entry
   * creation (V21-7) — NOT the raw fingerprint, which would leak
   * OAuth/env rotation timing through snapshot diffs. `refs` is the
   * count of sessions currently attached. `status` is the per-entry
   * runtime status (`connected` / `connecting` / `disconnected`) so
   * dashboards can show per-entry health when the aggregated
   * `mcpStatus` rolls up to `connected` while one entry is still
   * reconnecting.
   *
   * Old SDK clients ignore the field per the additive-only protocol
   * contract; new clients gate UI on `entryCount > 1`. The pair
   * (`entryCount`, `entrySummary`) is always present together when
   * advertised — `mcp_workspace_pool` capability tag implies both.
   */
  entrySummary?: ReadonlyArray<{
    entryIndex: number;
    refs: number;
    status: ServeMcpServerRuntimeStatus;
  }>;
}

/** Budget mode for the MCP client guardrails. */
export type ServeMcpBudgetMode = 'enforce' | 'warn' | 'off';

/**
 * MCP budget status cell. Surfaced as one entry in
 * `WorkspaceMcpResult.budgets[]`. Daemons advertising
 * `mcp_workspace_pool` emit workspace-scoped accounting; the legacy no-pool
 * fallback emits session-scoped accounting.
 *
 * Consumers MUST tolerate additional entries with unrecognized
 * `scope` values — drop them rather than failing.
 */
export interface ServeMcpBudgetStatusCell extends ServeStatusCell {
  kind: 'mcp_budget';
  /**
   * Identifies which accounting scope this cell describes.
   *
   * `'workspace'` means sessions inside the selected runtime share an MCP pool
   * and budget. `'session'` is the legacy per-session manager used when
   * `mcp_workspace_pool` is absent.
   *
   * The `string & {}` widening keeps IDE autocomplete + literal narrowing for
   * known scopes while allowing unknown scopes through without a compile-time
   * break. Consumers drop unrecognized scopes rather than failing.
   */
  scope: 'session' | 'workspace' | (string & {});
  /** Live (CONNECTED) MCP client count at snapshot time. */
  liveCount: number;
  /** Configured cap (positive integer). Absent only when mode is `off`. */
  budget?: number;
  /** Active enforcement mode. `off` mode produces no cell — `budgets: []`. */
  mode: ServeMcpBudgetMode;
  /** Servers refused during the most recent discovery pass. */
  refusedCount: number;
}

export interface WorkspaceMcpResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  initialized: boolean;
  discoveryState?: ServeMcpDiscoveryState;
  /** Child support for restarting the configured HTTP or SSE endpoint. */
  configuredRestartSupportedByOwner?: true;
  /** Saved OAuth status and mutations use the workspace owner's endpoint. */
  endpointScopedMcpAuthSupportedByOwner?: true;
  servers: ServeWorkspaceMcpServerStatus[];
  errors?: ServeStatusCell[];
  /** The budget feature: live MCP client count (sum across all transports). */
  clientCount?: number;
  /** The budget feature: configured budget. Absent when no cap was set. */
  clientBudget?: number;
  /** The budget feature: active enforcement mode. Absent on older daemons. */
  budgetMode?: ServeMcpBudgetMode;
  /**
   * The budget feature: workspace-level status cells for budget enforcement. Always
   * an array (possibly empty) on newer daemons; absent on older
   * daemons. A future version may add a `scope: 'pool'` cell alongside.
   */
  budgets?: ServeMcpBudgetStatusCell[];
}

export interface ServeWorkspaceMcpToolStatus {
  /** What the model calls it. */
  name: string;
  /** What the server calls it. */
  serverToolName?: string;
  description?: string;
  schema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
  isValid: boolean;
  invalidReason?: string;
}

export interface WorkspaceMcpToolsResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  acpChannelLive: boolean;
  tools: ServeWorkspaceMcpToolStatus[];
  errors?: ServeStatusCell[];
}

/**
 * One resource advertised by an MCP server (`resources/list`). Mirrors
 * the `MCPResourceDisplayInfo` the TUI `/mcp` dialog renders: metadata
 * only (no content). The content is read on demand in-chat via the
 * `@<serverName>:<uri>` reference, which the frontend reconstructs from
 * `serverName` (the parent `WorkspaceMcpResourcesResult`) + `uri`.
 */
export interface ServeWorkspaceMcpResourceStatus {
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/**
 * Drill-down payload for `GET /workspace/mcp/:server/resources`. Mirrors
 * `WorkspaceMcpToolsResult` — resources are a per-server drill-down
 * exactly like tools, kept off the base `/workspace/mcp` status so that
 * frequently-polled payload stays lean.
 */
export interface WorkspaceMcpResourcesResult {
  v: typeof STATUS_SCHEMA_VERSION;
  workspaceCwd: string;
  serverName: string;
  initialized: boolean;
  acpChannelLive: boolean;
  resources: ServeWorkspaceMcpResourceStatus[];
  errors?: ServeStatusCell[];
}

export type WorkspaceMcpReloadParams = {
  cwd: string;
  /**
   * Connects every server again, also one whose settings are the same. Not
   * together with `forceReconnectWhich`.
   */
  forceReconnectAll?: boolean;
  /** Connects these again. */
  forceReconnectWhich?: string[];
};

export type WorkspaceMcpRestartEntryIndex = number | 'configured' | '*';

export type WorkspaceMcpRestartParams = {
  serverName: string;
  /**
   * Only this connection, as `entrySummary` numbers them, or the endpoint in
   * the settings of `cwd`. Omission and `*` select all same-name connections.
   */
  entryIndex?: WorkspaceMcpRestartEntryIndex | 'endpoint';
  cwd?: string;
  /** Private parent request for the endpoint selected by the managing child. */
  includePrivateEndpoint?: true;
  /** Used by the parent to target the same endpoint in another child. */
  endpointId?: string;
};

/** Discriminated union for MCP server restart outcomes. */
export type RestartMcpServerResult =
  | { serverName: string; restarted: true; durationMs: number }
  | {
      serverName: string;
      restarted: false;
      skipped: true;
      reason:
        | 'in_flight'
        | 'disabled'
        | 'budget_would_exceed'
        | 'authentication_required';
    }
  /** A child whose sessions share connections; empty when none matched. */
  | {
      serverName: string;
      entries: Array<{
        entryIndex: number;
        restarted: boolean;
        durationMs?: number;
        reason?: string;
      }>;
    };

export type WorkspaceMcpRestartChildResult = RestartMcpServerResult & {
  /** Null means the scoped restart has no shareable endpoint ID. */
  restartEndpointId?: string | null;
};

/** `approve` is only for a server that the project brings. */
export type McpManageAction =
  | 'approve'
  | 'enable'
  | 'disable'
  | 'authenticate'
  | 'clear-auth';

export type WorkspaceMcpManageParams = {
  serverName: string;
  action: McpManageAction;
  originatorClientId?: string;
  /** Asks for the fields that only the private daemon parent gets. */
  includePrivateOAuth?: boolean;
};

export interface WorkspaceMcpManageResult {
  serverName: string;
  action: McpManageAction;
  ok: true;
  /** Scoped Clear reports saved grant changes here. Absent for `authenticate`. */
  changed?: boolean;
  /** For the user, from `authenticate`. */
  messages?: string[];
  /** Where the user has to log in. */
  authUrl?: string;
  /**
   * The login goes on after the answer. `authenticationState` in the status
   * says how it ended.
   */
  pending?: boolean;
  /** Only with `includePrivateOAuth`. */
  oauthAttemptId?: string;
  /**
   * Only with `includePrivateOAuth`: the endpoint to disconnect if it has no
   * saved login. Null when the other children have nothing to do.
   */
  oauthEndpointId?: string | null;
}

export function toPublicWorkspaceMcpManageResult(
  result: WorkspaceMcpManageResult,
): Omit<WorkspaceMcpManageResult, 'oauthAttemptId' | 'oauthEndpointId'> {
  const {
    oauthAttemptId: _oauthAttemptId,
    oauthEndpointId,
    ...response
  } = result;
  if (response.action === 'clear-auth' && isMcpEndpointId(oauthEndpointId)) {
    response.changed = true;
  }
  return response;
}

/** Available only to the private daemon parent that started the attempt. */
export interface WorkspaceMcpOAuthOutcome {
  id: string;
  state: 'pending' | 'succeeded' | 'failed';
  endpointId?: string;
}

export const MCP_OAUTH_CLEAR_PARTIAL_MESSAGE =
  'Other sessions may still be connected. Restart the affected sessions to disconnect them.';

/**
 * Reverse tool channel marker (issue #5626, Phase 2). The parent serve process
 * stamps this boolean on a client-hosted (extension) MCP server's
 * runtime-MCP-add config. The `qwen --acp` child reads it in its
 * `workspaceMcpRuntimeAdd` handler to (1) KEEP `type: 'sdk'` instead of
 * stripping it and (2) let the session `McpClientManager` bind that server's
 * `sendSdkMcpMessage` to the `qwen/control/client_mcp/message` ext-method.
 */
export const CLIENT_MCP_OVER_WS_CONFIG_FLAG = '__clientMcpOverWs';

/**
 * In a server's config: skips the server, as `runtime_name_conflict`, when
 * another one was added under the name before.
 */
export const RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG = '__qwenRuntimeMcpIfAbsent';

/**
 * A server as in the settings' `mcpServers`. It can come from a client, so the
 * child leaves out what would give it more rights than the user gave: `trust`,
 * `cwd`, `env`, `headers`, `oauth`, `authProviderType`, `includeTools`,
 * `excludeTools`, `scope` and `type`.
 */
export type ClientMcpOverWsRuntimeConfig = Record<string, unknown> & {
  [CLIENT_MCP_OVER_WS_CONFIG_FLAG]?: boolean;
  [RUNTIME_MCP_IF_ABSENT_CONFIG_FLAG]?: boolean;
};

export type RuntimeMcpServerAddParams = {
  /** At most 256 letters, digits, `_` and `-`. */
  name: string;
  config: ClientMcpOverWsRuntimeConfig;
  /** `daemon` when it is absent. */
  originatorClientId?: string;
};

export type RuntimeMcpServerRemoveParams = {
  name: string;
  originatorClientId?: string;
};

export type SessionRuntimeMcpServerParams = {
  sessionId: string;
  /**
   * The daemon's own server. Others cannot replace or remove it, and an
   * exclusion of all servers does not affect it.
   */
  firstParty?: boolean;
};

export type RuntimeMcpServerAddResult =
  | {
      name: string;
      transport: ServeMcpTransport;
      /** Whether it took the place of a server added before. */
      replaced: boolean;
      /** Whether the settings have a server of this name, now not in use. */
      shadowedSettings: boolean;
      /** Only with `firstParty`: whether that server was in use. */
      shadowedLiveSettings?: boolean;
      toolCount: number;
      originatorClientId: string;
    }
  | {
      name: string;
      skipped: true;
      reason: 'budget_warning_only' | 'runtime_name_conflict';
    };

export type RuntimeMcpServerRemoveResult =
  | {
      name: string;
      removed: true;
      /** Whether the settings have a server of this name. */
      wasShadowingSettings: boolean;
      originatorClientId: string;
    }
  | { name: string; skipped: true; reason: 'not_present' };

export type BridgeMcpAppToolCall = {
  serverName: string;
  /** The page that makes the call, a resource of the same server. */
  resourceUri: string;
  name: string;
  arguments: Record<string, unknown>;
};

/** The tool's result as the server gave it. */
export interface BridgeMcpAppToolResult {
  content?: Array<{
    type: string;
    text?: string;
    data?: string;
    mimeType?: string;
    [key: string]: unknown;
  }>;
  /** Also when the call was not allowed. */
  isError?: boolean;
  structuredContent?: unknown;
  [key: string]: unknown;
}

export type ClientMcpMessageParams = {
  /** The session that uses the server; absent when it is the workspace. */
  sessionId?: string;
  /** The name it was added under. */
  server: string;
  /** A JSON-RPC message. */
  payload: object;
};

export type ClientMcpMessageResult = {
  /** The server's answer. For a notification any object. */
  payload: object;
};

export interface McpRefusedServer {
  name: string;
  transport: ServeMcpTransport;
  reason: 'budget_exhausted';
}

/** The counts are of connected servers and of servers with a place. */
export type McpBudgetEvent =
  | {
      /** Sent again only after the use fell well below the threshold. */
      kind: 'budget_warning';
      liveCount: number;
      reservedCount: number;
      budget: number;
      thresholdRatio: 0.75;
      mode: 'warn' | 'enforce';
    }
  | {
      kind: 'refused_batch';
      refusedServers: McpRefusedServer[];
      budget: number;
      liveCount: number;
      reservedCount: number;
      mode: 'enforce';
    };
