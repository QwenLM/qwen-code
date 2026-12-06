/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import type { SubSessionPrepareCoordinator } from '../sub-session-prepare.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { AcpConnection } from './connection-registry.js';
import { QWEN_METHOD_NS, RPC, error, type JsonRpcId } from './json-rpc.js';

export interface SessionMcpPrepareDispatchContext {
  readonly bridge: HttpAcpBridge;
  readonly boundWorkspace: string;
  readonly workspaceRegistry?: WorkspaceRegistry;
  readonly subSessionPrepare: SubSessionPrepareCoordinator;
  readonly maxNameLength: number;
  readonly sessionCtx: (
    conn: AcpConnection,
    sessionId: string,
    loopback: boolean,
  ) => { clientId: string };
  readonly replyConn: (
    conn: AcpConnection,
    id: JsonRpcId | undefined,
    result: unknown,
  ) => void;
}

function isValidRuntimeMcpName(name: string, maxNameLength: number): boolean {
  return (
    name.length > 0 &&
    name.length <= maxNameLength &&
    /^[A-Za-z0-9_-]+$/.test(name) &&
    name !== '__proto__' &&
    name !== 'constructor' &&
    name !== 'prototype'
  );
}

function resolveSessionMcpTargetBridge(
  ctx: SessionMcpPrepareDispatchContext,
  conn: AcpConnection,
  id: JsonRpcId | undefined,
  sessionId: string,
): HttpAcpBridge | undefined {
  try {
    ctx.bridge.getSessionSummary(sessionId);
    return ctx.bridge;
  } catch {
    const resolution =
      ctx.workspaceRegistry?.resolveLiveSessionOwner(sessionId);
    if (!resolution || resolution.kind === 'not_found') {
      if (id !== undefined) {
        conn.sendConn(
          error(id, RPC.INVALID_PARAMS, `No session with id "${sessionId}"`, {
            httpStatus: 404,
            code: 'session_not_found',
          }),
        );
      }
      return undefined;
    }
    if (resolution.kind === 'unavailable') {
      if (id !== undefined) {
        conn.sendConn(
          error(
            id,
            RPC.INTERNAL_ERROR,
            'Workspace runtime is currently unavailable.',
            {
              httpStatus: 503,
              code: 'workspace_runtime_unavailable',
            },
          ),
        );
      }
      return undefined;
    }
    if (resolution.kind === 'ambiguous') {
      if (id !== undefined) {
        conn.sendConn(
          error(id, RPC.INTERNAL_ERROR, 'Session has multiple live owners.', {
            httpStatus: 500,
            code: 'ambiguous_session_owner',
          }),
        );
      }
      return undefined;
    }
    if (!resolution.runtime.primary && !resolution.runtime.trusted) {
      if (id !== undefined) {
        conn.sendConn(
          error(id, RPC.INVALID_PARAMS, 'Workspace is not trusted.', {
            httpStatus: 403,
            code: 'untrusted_workspace',
          }),
        );
      }
      return undefined;
    }
    return resolution.runtime.bridge;
  }
}

function resolveAuthorizedMcpOriginator(
  ctx: SessionMcpPrepareDispatchContext,
  conn: AcpConnection,
  sessionId: string,
  targetBridge: HttpAcpBridge,
  loopback: boolean,
): string | undefined {
  if (conn.ownsSession(sessionId)) {
    return ctx.sessionCtx(conn, sessionId, loopback).clientId;
  }
  let parentSessionId: string | undefined;
  try {
    parentSessionId = targetBridge.getSessionSummary(sessionId).parentSessionId;
  } catch {
    parentSessionId = undefined;
  }
  if (!parentSessionId || !conn.ownsSession(parentSessionId)) {
    return undefined;
  }
  const parentClientId = ctx.sessionCtx(
    conn,
    parentSessionId,
    loopback,
  ).clientId;
  const ownerId =
    ctx.bridge.getSessionOwnerClientId?.(parentSessionId) ??
    (() => {
      const found =
        ctx.workspaceRegistry?.resolveLiveSessionOwner(parentSessionId);
      if (
        found?.kind === 'found' &&
        (found.runtime.primary || found.runtime.trusted)
      ) {
        return found.runtime.bridge.getSessionOwnerClientId?.(parentSessionId);
      }
      return undefined;
    })();
  return ownerId === parentClientId ? parentClientId : undefined;
}

export async function handleSessionMcpOrPrepareMethod(opts: {
  readonly ctx: SessionMcpPrepareDispatchContext;
  readonly method: string;
  readonly conn: AcpConnection;
  readonly id: JsonRpcId | undefined;
  readonly params: Record<string, unknown>;
  readonly loopback: boolean;
  readonly assertGenerationOpen?: () => void;
}): Promise<boolean> {
  const { ctx, method, conn, id, params, loopback, assertGenerationOpen } =
    opts;

  switch (method) {
    case `${QWEN_METHOD_NS}session/mcp/servers/add`: {
      const sessionId =
        typeof params['sessionId'] === 'string'
          ? params['sessionId'].trim()
          : '';
      if (!sessionId) {
        if (id !== undefined) {
          conn.sendConn(error(id, RPC.INVALID_PARAMS, '`sessionId` required'));
        }
        return true;
      }
      const name = String(params['name'] ?? '');
      if (!isValidRuntimeMcpName(name, ctx.maxNameLength)) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              `\`name\` required, alphanumeric/underscore/hyphen only, max ${ctx.maxNameLength} chars`,
              { httpStatus: 400, code: 'invalid_server_name' },
            ),
          );
        }
        return true;
      }
      const config = params['config'];
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        if (id !== undefined) {
          conn.sendConn(
            error(id, RPC.INVALID_PARAMS, '`config` required, must be object'),
          );
        }
        return true;
      }
      const targetBridge = resolveSessionMcpTargetBridge(
        ctx,
        conn,
        id,
        sessionId,
      );
      if (!targetBridge) return true;
      const originatorClientId = resolveAuthorizedMcpOriginator(
        ctx,
        conn,
        sessionId,
        targetBridge,
        loopback,
      );
      if (!originatorClientId) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              'Connection is not authorized to mutate runtime MCP servers for this session.',
              { httpStatus: 403, code: 'forbidden_session_client' },
            ),
          );
        }
        return true;
      }
      const result = await targetBridge.addSessionRuntimeMcpServer(
        sessionId,
        name,
        config as Record<string, unknown>,
        originatorClientId,
      );
      assertGenerationOpen?.();
      ctx.replyConn(conn, id, result as unknown);
      return true;
    }

    case `${QWEN_METHOD_NS}session/mcp/servers/remove`: {
      const sessionId =
        typeof params['sessionId'] === 'string'
          ? params['sessionId'].trim()
          : '';
      if (!sessionId) {
        if (id !== undefined) {
          conn.sendConn(error(id, RPC.INVALID_PARAMS, '`sessionId` required'));
        }
        return true;
      }
      const name = String(params['name'] ?? '');
      if (!isValidRuntimeMcpName(name, ctx.maxNameLength)) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              `\`name\` required, alphanumeric/underscore/hyphen only, max ${ctx.maxNameLength} chars`,
              { httpStatus: 400, code: 'invalid_server_name' },
            ),
          );
        }
        return true;
      }
      const targetBridge = resolveSessionMcpTargetBridge(
        ctx,
        conn,
        id,
        sessionId,
      );
      if (!targetBridge) return true;
      const originatorClientId = resolveAuthorizedMcpOriginator(
        ctx,
        conn,
        sessionId,
        targetBridge,
        loopback,
      );
      if (!originatorClientId) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              'Connection is not authorized to mutate runtime MCP servers for this session.',
              { httpStatus: 403, code: 'forbidden_session_client' },
            ),
          );
        }
        return true;
      }
      const result = await targetBridge.removeSessionRuntimeMcpServer(
        sessionId,
        name,
        originatorClientId,
      );
      assertGenerationOpen?.();
      ctx.replyConn(conn, id, result as unknown);
      return true;
    }

    case `${QWEN_METHOD_NS}session/sub_session_prepare/enable`: {
      const sessionId =
        typeof params['sessionId'] === 'string'
          ? params['sessionId'].trim()
          : '';
      if (!sessionId || !conn.ownsSession(sessionId)) {
        if (id !== undefined) {
          conn.sendConn(
            error(id, RPC.INVALID_PARAMS, 'Connection does not own session.', {
              httpStatus: 403,
              code: 'not_session_owner',
            }),
          );
        }
        return true;
      }
      const clientId = ctx.sessionCtx(conn, sessionId, loopback).clientId;
      ctx.bridge.getSessionSummary(sessionId);
      if (ctx.bridge.getSessionOwnerClientId?.(sessionId) !== clientId) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              'Only the authoritative session owner may register sub-session preparation.',
              { httpStatus: 403, code: 'not_session_owner' },
            ),
          );
        }
        return true;
      }
      const result = ctx.subSessionPrepare.register(
        ctx.boundWorkspace,
        sessionId,
        clientId,
      );
      assertGenerationOpen?.();
      ctx.replyConn(conn, id, { ok: true, ...result });
      return true;
    }

    case `${QWEN_METHOD_NS}session/sub_session_prepare/disable`: {
      const sessionId =
        typeof params['sessionId'] === 'string'
          ? params['sessionId'].trim()
          : '';
      if (!sessionId || !conn.ownsSession(sessionId)) {
        if (id !== undefined) {
          conn.sendConn(
            error(id, RPC.INVALID_PARAMS, 'Connection does not own session.', {
              httpStatus: 403,
              code: 'not_session_owner',
            }),
          );
        }
        return true;
      }
      const clientId = ctx.sessionCtx(conn, sessionId, loopback).clientId;
      ctx.bridge.getSessionSummary(sessionId);
      if (ctx.bridge.getSessionOwnerClientId?.(sessionId) !== clientId) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              'Only the authoritative session owner may unregister sub-session preparation.',
              { httpStatus: 403, code: 'not_session_owner' },
            ),
          );
        }
        return true;
      }
      const result = ctx.subSessionPrepare.unregister(
        ctx.boundWorkspace,
        sessionId,
        clientId,
      );
      assertGenerationOpen?.();
      ctx.replyConn(conn, id, { ok: true, ...result });
      return true;
    }

    case `${QWEN_METHOD_NS}session/sub_session_prepare/ack`: {
      const sessionId =
        typeof params['sessionId'] === 'string'
          ? params['sessionId'].trim()
          : '';
      const requestId =
        typeof params['requestId'] === 'string'
          ? params['requestId'].trim()
          : '';
      const action = params['action'];
      const reason = params['reason'];
      if (!sessionId || !requestId || !conn.ownsSession(sessionId)) {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              'Valid owned `sessionId` and `requestId` are required.',
              { httpStatus: 400 },
            ),
          );
        }
        return true;
      }
      if (action !== 'ready' && action !== 'abort') {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              '`action` must be "ready" or "abort"',
              {
                httpStatus: 400,
                code: 'invalid_prepare_action',
              },
            ),
          );
        }
        return true;
      }
      if (reason !== undefined && typeof reason !== 'string') {
        if (id !== undefined) {
          conn.sendConn(
            error(
              id,
              RPC.INVALID_PARAMS,
              '`reason` must be a string when provided',
              { httpStatus: 400, code: 'invalid_prepare_reason' },
            ),
          );
        }
        return true;
      }
      const clientId = ctx.sessionCtx(conn, sessionId, loopback).clientId;
      const result = ctx.subSessionPrepare.acknowledge({
        workspaceCwd: ctx.boundWorkspace,
        parentSessionId: sessionId,
        requestId,
        clientId,
        action,
        ...(reason !== undefined ? { reason } : {}),
      });
      if (!result.ok) {
        if (id !== undefined) {
          conn.sendConn(
            error(id, RPC.INVALID_PARAMS, result.error, {
              httpStatus: result.status,
              code: result.code,
            }),
          );
        }
        return true;
      }
      assertGenerationOpen?.();
      ctx.replyConn(conn, id, result);
      return true;
    }

    default:
      return false;
  }
}
