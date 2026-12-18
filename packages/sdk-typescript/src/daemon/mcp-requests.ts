/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  MCP_RESTART_SERVER_DEADLINE_MS,
  MCP_RESTART_CLIENT_HEADROOM_MS,
} from '@qwen-code/acp-bridge/mcpTimeouts';
import type {
  DaemonMcpManageAction,
  DaemonRuntimeMcpAddRequest,
  DaemonSubSessionPrepareAckRequest,
} from './types.js';

// Server deadline + headroom so the client never races the daemon's own budget.
export const MCP_RESTART_DEFAULT_TIMEOUT_MS =
  MCP_RESTART_SERVER_DEADLINE_MS + MCP_RESTART_CLIENT_HEADROOM_MS;

interface Options {
  clientId?: string;
  timeoutMs?: number;
}

function runtimeOptions(opts?: Options) {
  return {
    clientId: opts?.clientId,
    timeoutMs: opts?.timeoutMs ?? MCP_RESTART_DEFAULT_TIMEOUT_MS,
  };
}

export function manageMcp(
  server: string,
  action: DaemonMcpManageAction,
  opts?: Options,
) {
  return [
    `/workspace/mcp/${encodeURIComponent(server)}/${encodeURIComponent(action)}`,
    'POST /workspace/mcp/:server/:action',
    { method: 'POST', body: {}, ...runtimeOptions(opts) },
  ] as const;
}

export function addRuntimeMcp(
  request: DaemonRuntimeMcpAddRequest,
  opts?: Options,
) {
  return [
    '/workspace/mcp/servers',
    'POST /workspace/mcp/servers',
    { method: 'POST', body: request, ...runtimeOptions(opts) },
  ] as const;
}

export function removeRuntimeMcp(name: string, opts?: Options) {
  return [
    `/workspace/mcp/servers/${encodeURIComponent(name)}`,
    'DELETE /workspace/mcp/servers/:name',
    { method: 'DELETE', ...runtimeOptions(opts) },
  ] as const;
}

export function addSessionMcp(
  sessionId: string,
  request: DaemonRuntimeMcpAddRequest,
  opts?: Options,
) {
  return [
    `/session/${encodeURIComponent(sessionId)}/mcp/servers`,
    'POST /session/:id/mcp/servers',
    { method: 'POST', body: request, ...runtimeOptions(opts) },
  ] as const;
}

export function removeSessionMcp(
  sessionId: string,
  name: string,
  opts?: Options,
) {
  return [
    `/session/${encodeURIComponent(sessionId)}/mcp/servers/${encodeURIComponent(name)}`,
    'DELETE /session/:id/mcp/servers/:name',
    { method: 'DELETE', ...runtimeOptions(opts) },
  ] as const;
}

export function enablePrepare(sessionId: string, opts?: Options) {
  return [
    `/session/${encodeURIComponent(sessionId)}/sub-session-prepare`,
    'POST /session/:id/sub-session-prepare',
    {
      method: 'POST',
      body: {},
      clientId: opts?.clientId,
      timeoutMs: opts?.timeoutMs,
    },
  ] as const;
}

export function disablePrepare(sessionId: string, opts?: Options) {
  return [
    `/session/${encodeURIComponent(sessionId)}/sub-session-prepare`,
    'DELETE /session/:id/sub-session-prepare',
    { method: 'DELETE', clientId: opts?.clientId, timeoutMs: opts?.timeoutMs },
  ] as const;
}

export function acknowledgePrepare(
  sessionId: string,
  requestId: string,
  response: DaemonSubSessionPrepareAckRequest,
  opts?: Options,
) {
  return [
    `/session/${encodeURIComponent(sessionId)}/sub-session-prepare/${encodeURIComponent(requestId)}`,
    'POST /session/:id/sub-session-prepare/:requestId',
    {
      method: 'POST',
      body: response,
      clientId: opts?.clientId,
      timeoutMs: opts?.timeoutMs,
    },
  ] as const;
}
