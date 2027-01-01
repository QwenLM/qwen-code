/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { RequestError } from '@agentclientprotocol/sdk';
import type { BridgeMcpAppToolResult } from '@qwen-code/acp-protocol/child/families/mcp.js';
import { MCP_APP_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  asWireRecord,
  type ProtocolHandler,
  type ProtocolHandlerEntry,
} from '../child-protocol.js';
import { normalizeSessionId } from '../session-id.js';

export type SessionMcpAppMethod =
  | typeof MCP_APP_METHODS.call
  | typeof MCP_APP_METHODS.cancel;

const MCP_APP_CALL_ID_PREFIX = 'mcp-app-';

export interface McpAppToolCallPayload {
  readonly serverName: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
}

export interface SessionMcpAppSessionManager {
  getResources?(): ReadonlyArray<{
    readonly serverName: string;
    readonly uri: string;
  }>;
  getAllDiscoveredMcpTools?(): ReadonlyArray<{
    readonly serverName: string;
    readonly toolName: string;
    readonly qualifiedName?: string;
    readonly source?: string;
    readonly tool: unknown;
  }>;
}

export interface SessionMcpAppHost {
  isTrustedParent(): boolean;
  isLive(sessionId: string): boolean;
  getSessionMcpManager?(
    sessionId: string,
  ): SessionMcpAppSessionManager | undefined;
  getSessionSignal?(sessionId: string): AbortSignal | undefined;
  callMcpTool(
    sessionId: string,
    payload: McpAppToolCallPayload,
    signal: AbortSignal,
  ): Promise<unknown>;
}

export interface SessionMcpAppController {
  handlers(): readonly [
    ProtocolHandlerEntry<typeof MCP_APP_METHODS.call>,
    ProtocolHandlerEntry<typeof MCP_APP_METHODS.cancel>,
  ];
  cancelSession(sessionId: string): void;
  dispose(): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readToolMeta(tool: unknown): Record<string, unknown> | undefined {
  if (!isPlainObject(tool)) return undefined;
  if (isPlainObject(tool['_meta'])) return tool['_meta'];
  const definition = tool['definition'];
  if (isPlainObject(definition) && isPlainObject(definition['_meta'])) {
    return definition['_meta'];
  }
  return undefined;
}

function isMcpAppToolVisible(tool: unknown): boolean {
  const meta = readToolMeta(tool);
  const ui = isPlainObject(meta) ? meta['ui'] : undefined;
  if (!isPlainObject(ui) || !Object.hasOwn(ui, 'visibility')) return true;
  const visibility = ui['visibility'];
  return (
    Array.isArray(visibility) &&
    visibility.every((value) => value === 'model' || value === 'app') &&
    visibility.includes('app')
  );
}

function toolResourceUri(tool: unknown): string | undefined {
  const meta = readToolMeta(tool);
  if (!meta) return undefined;
  const ui = meta['ui'];
  if (isPlainObject(ui) && typeof ui['resourceUri'] === 'string') {
    return ui['resourceUri'];
  }
  if (typeof meta['ui/resourceUri'] === 'string') {
    return meta['ui/resourceUri'];
  }
  return undefined;
}

function assertMcpAppAvailability(
  mcpManager: SessionMcpAppSessionManager | undefined,
  request: { serverName: string; resourceUri: string; name: string },
): void {
  if (!mcpManager) return;

  const tools = mcpManager.getAllDiscoveredMcpTools?.();
  const resources = mcpManager.getResources?.();
  if (tools !== undefined || resources !== undefined) {
    const hasResourceInTools =
      tools?.some(
        (entry) =>
          entry.serverName === request.serverName &&
          toolResourceUri(entry.tool) === request.resourceUri,
      ) ?? false;
    const hasResourceInCatalog =
      resources?.some(
        (resource) =>
          resource.serverName === request.serverName &&
          resource.uri === request.resourceUri,
      ) ?? false;
    if (!hasResourceInTools && !hasResourceInCatalog) {
      throw RequestError.invalidParams(
        { errorKind: 'mcp_app_resource_unavailable' },
        'MCP App resource is not available in this session',
      );
    }
  }

  if (tools !== undefined) {
    const toolEntry = tools.find(
      (entry) =>
        entry.source !== 'auth' &&
        entry.serverName === request.serverName &&
        (entry.toolName === request.name ||
          entry.qualifiedName === request.name),
    );
    if (!toolEntry || !isMcpAppToolVisible(toolEntry.tool)) {
      throw RequestError.invalidParams(
        { errorKind: 'mcp_app_tool_unavailable' },
        'MCP App tool is not available on this server',
      );
    }
  }
}

function isMcpControlResult(
  value: unknown,
): value is { ok: boolean; response?: unknown; error?: unknown } {
  return isPlainObject(value) && typeof value['ok'] === 'boolean';
}

function isToolUnavailableError(message: string): boolean {
  return (
    message.startsWith('Unknown tool ') ||
    message.includes('not available to apps')
  );
}

function requireTrustedAndIds(
  params: Record<string, unknown>,
  host: SessionMcpAppHost,
): { sessionId: string; callId: string } {
  if (!host.isTrustedParent()) {
    throw RequestError.invalidParams(
      undefined,
      'MCP App calls require a trusted private ACP parent',
    );
  }
  const rawSessionId = params['sessionId'];
  const callId = params['callId'];
  if (
    typeof rawSessionId !== 'string' ||
    rawSessionId.length === 0 ||
    typeof callId !== 'string' ||
    !callId.startsWith(MCP_APP_CALL_ID_PREFIX) ||
    callId.length === MCP_APP_CALL_ID_PREFIX.length
  ) {
    throw RequestError.invalidParams(
      undefined,
      'Invalid MCP App session or call id',
    );
  }
  const sessionId = normalizeSessionId(rawSessionId);
  if (!host.isLive(sessionId)) {
    throw RequestError.invalidParams(
      undefined,
      `Session not found: ${sessionId}`,
    );
  }
  return { sessionId, callId };
}

export function createSessionMcpAppControl(
  host: SessionMcpAppHost,
): SessionMcpAppController {
  const activeCalls = new Map<string, Map<string, AbortController>>();

  function getOrCreateSessionCalls(
    sessionId: string,
  ): Map<string, AbortController> {
    let calls = activeCalls.get(sessionId);
    if (!calls) {
      calls = new Map();
      activeCalls.set(sessionId, calls);
    }
    return calls;
  }

  function releaseCall(
    sessionId: string,
    callId: string,
    controller: AbortController,
  ): void {
    const calls = activeCalls.get(sessionId);
    if (!calls || calls.get(callId) !== controller) return;
    calls.delete(callId);
    if (calls.size === 0) activeCalls.delete(sessionId);
  }

  const handleCall: ProtocolHandler<typeof MCP_APP_METHODS.call> = async (
    params,
  ): Promise<BridgeMcpAppToolResult> => {
    const rawParams = asWireRecord(params);
    const { sessionId, callId } = requireTrustedAndIds(rawParams, host);
    const serverName = rawParams['serverName'];
    const resourceUri = rawParams['resourceUri'];
    const name = rawParams['name'];
    const args = rawParams['arguments'];
    if (
      typeof serverName !== 'string' ||
      serverName.length === 0 ||
      typeof resourceUri !== 'string' ||
      !resourceUri.startsWith('ui://') ||
      typeof name !== 'string' ||
      name.length === 0 ||
      !isPlainObject(args)
    ) {
      throw RequestError.invalidParams(undefined, 'Invalid MCP App tool call');
    }

    const sessionCalls = activeCalls.get(sessionId);
    if (sessionCalls?.has(callId)) {
      throw RequestError.invalidParams(
        { errorKind: 'mcp_app_call_duplicate' },
        'Duplicate MCP App call',
      );
    }

    assertMcpAppAvailability(host.getSessionMcpManager?.(sessionId), {
      serverName,
      resourceUri,
      name,
    });

    const controller = new AbortController();
    getOrCreateSessionCalls(sessionId).set(callId, controller);

    const sessionSignal = host.getSessionSignal?.(sessionId);
    const onSessionAbort = () => controller.abort(sessionSignal?.reason);
    if (sessionSignal) {
      if (sessionSignal.aborted) {
        controller.abort(sessionSignal.reason);
      } else {
        sessionSignal.addEventListener('abort', onSessionAbort, { once: true });
      }
    }

    try {
      controller.signal.throwIfAborted();
      const raw = await host.callMcpTool(
        sessionId,
        { serverName, toolName: name, arguments: args },
        controller.signal,
      );
      controller.signal.throwIfAborted();

      if (isMcpControlResult(raw)) {
        if (raw.ok) {
          return isPlainObject(raw.response)
            ? (raw.response as BridgeMcpAppToolResult)
            : { content: [] };
        }
        const errorMessage =
          typeof raw.error === 'string' && raw.error.length > 0
            ? raw.error
            : 'MCP App tool call was not executed.';
        if (isToolUnavailableError(errorMessage)) {
          throw RequestError.invalidParams(
            { errorKind: 'mcp_app_tool_unavailable' },
            errorMessage,
          );
        }
        return {
          isError: true,
          content: [{ type: 'text', text: errorMessage }],
        };
      }

      return isPlainObject(raw)
        ? (raw as BridgeMcpAppToolResult)
        : { content: [] };
    } finally {
      if (sessionSignal) {
        sessionSignal.removeEventListener('abort', onSessionAbort);
      }
      releaseCall(sessionId, callId, controller);
    }
  };

  const handleCancel: ProtocolHandler<typeof MCP_APP_METHODS.cancel> = async (
    params,
  ): Promise<Record<string, never>> => {
    const { sessionId, callId } = requireTrustedAndIds(
      asWireRecord(params),
      host,
    );
    const calls = activeCalls.get(sessionId);
    const controller = calls?.get(callId);
    if (controller) {
      calls!.delete(callId);
      if (calls!.size === 0) activeCalls.delete(sessionId);
      controller.abort();
    }
    return {};
  };

  function cancelSession(sessionId: string): void {
    const key = normalizeSessionId(sessionId);
    const calls = activeCalls.get(key);
    if (!calls) return;
    activeCalls.delete(key);
    for (const controller of calls.values()) {
      controller.abort();
    }
  }

  function dispose(): void {
    const pending = [...activeCalls.values()];
    activeCalls.clear();
    for (const calls of pending) {
      for (const controller of calls.values()) {
        controller.abort();
      }
    }
  }

  return {
    handlers: () =>
      [
        [MCP_APP_METHODS.call, handleCall],
        [MCP_APP_METHODS.cancel, handleCancel],
      ] as const,
    cancelSession,
    dispose,
  };
}
