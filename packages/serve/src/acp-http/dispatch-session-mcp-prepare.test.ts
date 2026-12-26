/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type { HttpAcpBridge } from '@qwen-code/acp-bridge/bridgeTypes';
import { createSubSessionPrepareCoordinator } from '../sub-session-prepare.js';
import type { WorkspaceRegistry } from '../workspace-registry.js';
import type { AcpConnection } from './connection-registry.js';
import {
  handleSessionMcpOrPrepareMethod,
  type SessionMcpPrepareDispatchContext,
} from './dispatch-session-mcp-prepare.js';

function makeContext(
  resolution: ReturnType<WorkspaceRegistry['resolveLiveSessionOwner']>,
) {
  const sent: unknown[] = [];
  const replies: unknown[] = [];
  const bridge = {
    getSessionSummary: vi.fn(() => {
      throw new Error('not found on primary');
    }),
    addSessionRuntimeMcpServer: vi.fn(),
    removeSessionRuntimeMcpServer: vi.fn(),
  } as unknown as HttpAcpBridge;
  const workspaceRegistry = {
    resolveLiveSessionOwner: vi.fn(() => resolution),
  } as unknown as WorkspaceRegistry;
  const conn = {
    ownsSession: vi.fn(() => true),
    sendConn: vi.fn((frame: unknown) => sent.push(frame)),
  } as unknown as AcpConnection;
  const ctx: SessionMcpPrepareDispatchContext = {
    bridge,
    boundWorkspace: '/ws/primary',
    workspaceRegistry,
    subSessionPrepare: createSubSessionPrepareCoordinator(),
    sessionCtx: () => ({ clientId: 'client-1' }),
    replyConn: (_c, _id, result) => replies.push(result),
  };
  return { ctx, conn, sent, replies, bridge };
}

describe('handleSessionMcpOrPrepareMethod cross-workspace routing (#19254 R2-5)', () => {
  it('returns 503 workspace_runtime_unavailable when secondary owner is unavailable', async () => {
    const { ctx, conn, sent } = makeContext({ kind: 'unavailable' });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/mcp/servers/add',
      conn,
      id: 1,
      params: {
        sessionId: 'child-1',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 1,
      error: {
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          code: 'workspace_runtime_unavailable',
        },
      },
    });
  });

  it('returns 500 ambiguous_session_owner when multiple live owners match', async () => {
    const { ctx, conn, sent } = makeContext({
      kind: 'ambiguous',
      runtimes: [],
    });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/mcp/servers/remove',
      conn,
      id: 2,
      params: { sessionId: 'child-1', name: 'browser' },
      loopback: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 2,
      error: {
        data: {
          httpStatus: 500,
          errorKind: 'ambiguous_session_owner',
          code: 'ambiguous_session_owner',
        },
      },
    });
  });

  it('returns 404 session_not_found when no live owner exists', async () => {
    const { ctx, conn, sent } = makeContext({ kind: 'not_found' });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/mcp/servers/add',
      conn,
      id: 3,
      params: {
        sessionId: 'missing-1',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 3,
      error: {
        data: {
          httpStatus: 404,
          errorKind: 'session_not_found',
          code: 'session_not_found',
        },
      },
    });
  });

  it('returns 503 workspace_runtime_unavailable when primaryEntry is not active on not_found (#19254 R5-19)', async () => {
    const { ctx, conn, sent } = makeContext({ kind: 'not_found' });
    (
      ctx.workspaceRegistry as unknown as { primaryEntry: { state: string } }
    ).primaryEntry = { state: 'initializing' };
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/mcp/servers/add',
      conn,
      id: 31,
      params: {
        sessionId: 'missing-during-init',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 31,
      error: {
        data: {
          httpStatus: 503,
          errorKind: 'workspace_runtime_unavailable',
          code: 'workspace_runtime_unavailable',
        },
      },
    });
  });

  it('returns 400 invalid_params instead of 403 when enable/disable sessionId is blank (#19254 R5-7)', async () => {
    const { ctx, conn, sent } = makeContext({ kind: 'not_found' });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/sub_session_prepare/enable',
      conn,
      id: 32,
      params: { sessionId: '   ' },
      loopback: true,
    });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/sub_session_prepare/disable',
      conn,
      id: 33,
      params: {},
      loopback: true,
    });
    expect(sent[0]).toMatchObject({
      id: 32,
      error: {
        code: -32602,
        data: {
          httpStatus: 400,
          errorKind: 'invalid_params',
          code: 'invalid_params',
        },
      },
    });
    expect(sent[1]).toMatchObject({
      id: 33,
      error: {
        code: -32602,
        data: {
          httpStatus: 400,
          errorKind: 'invalid_params',
          code: 'invalid_params',
        },
      },
    });
  });

  it('returns 403 untrusted_workspace when resolved secondary workspace is untrusted', async () => {
    const secondaryBridge = {
      getSessionSummary: vi.fn(() => ({ sessionId: 'child-1' })),
      addSessionRuntimeMcpServer: vi.fn(),
    } as unknown as HttpAcpBridge;
    const { ctx, conn, sent } = makeContext({
      kind: 'found',
      runtime: {
        primary: false,
        trusted: false,
        bridge: secondaryBridge,
      } as unknown as Extract<
        ReturnType<WorkspaceRegistry['resolveLiveSessionOwner']>,
        { kind: 'found' }
      >['runtime'],
    });
    await handleSessionMcpOrPrepareMethod({
      ctx,
      method: '_qwen/session/mcp/servers/add',
      conn,
      id: 4,
      params: {
        sessionId: 'child-1',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      id: 4,
      error: {
        code: -32003,
        data: {
          httpStatus: 403,
          errorKind: 'untrusted_workspace',
          code: 'untrusted_workspace',
        },
      },
    });
    expect(secondaryBridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
  });

  it('rejects reserved JS property server names on add and remove (#19254 R3-18)', async () => {
    for (const reserved of ['__proto__', 'constructor', 'prototype']) {
      for (const [id, method, params] of [
        [
          10,
          '_qwen/session/mcp/servers/add',
          { sessionId: 'child-1', name: reserved, config: { command: 'node' } },
        ],
        [
          11,
          '_qwen/session/mcp/servers/remove',
          { sessionId: 'child-1', name: reserved },
        ],
      ] as const) {
        const { ctx, conn, sent } = makeContext({ kind: 'not_found' });
        await handleSessionMcpOrPrepareMethod({
          ctx,
          method,
          conn,
          id,
          params,
          loopback: true,
        });
        expect(sent[0]).toMatchObject({
          id,
          error: { data: { httpStatus: 400, code: 'invalid_server_name' } },
        });
      }
    }
  });

  it('rejects non-owner on prepare enable/disable and authorizes cross-workspace parent owner (#19254 R3-5/R3-13)', async () => {
    const secondaryBridge = {
      getSessionSummary: vi.fn((sid: string) =>
        sid === 'child-2'
          ? { sessionId: 'child-2', parentSessionId: 'parent-1' }
          : (() => {
              throw new Error('missing');
            })(),
      ),
      addSessionRuntimeMcpServer: vi.fn(async () => ({
        name: 'browser',
        sessionId: 'child-2',
        transport: 'stdio',
        replaced: false,
        shadowedSettings: false,
        toolCount: 1,
        originatorClientId: 'owner-1',
      })),
      removeSessionRuntimeMcpServer: vi.fn(async () => ({
        name: 'browser',
        removed: true,
        wasShadowingSettings: false,
        originatorClientId: 'owner-1',
      })),
    } as unknown as HttpAcpBridge;

    const sent: unknown[] = [];
    const replies: unknown[] = [];
    const primaryBridge = {
      getSessionSummary: vi.fn((sid: string) => {
        if (sid === 'parent-1') return { sessionId: 'parent-1' };
        throw new Error('not on primary');
      }),
      getSessionOwnerClientId: vi.fn((sid: string) =>
        sid === 'parent-1' ? 'owner-1' : undefined,
      ),
    } as unknown as HttpAcpBridge;
    const workspaceRegistry = {
      resolveLiveSessionOwner: vi.fn((sid: string) =>
        sid === 'child-2'
          ? {
              kind: 'found',
              runtime: {
                primary: false,
                trusted: true,
                bridge: secondaryBridge,
              },
            }
          : { kind: 'not_found' },
      ),
    } as unknown as WorkspaceRegistry;

    const observerConn = {
      ownsSession: vi.fn((sid: string) => sid === 'parent-1'),
      sendConn: vi.fn((frame: unknown) => sent.push(frame)),
    } as unknown as AcpConnection;
    const observerCtx: SessionMcpPrepareDispatchContext = {
      bridge: primaryBridge,
      boundWorkspace: '/ws/primary',
      workspaceRegistry,
      subSessionPrepare: createSubSessionPrepareCoordinator(),
      sessionCtx: () => ({ clientId: 'observer-2' }),
      replyConn: (_c, _id, result) => replies.push(result),
    };
    await handleSessionMcpOrPrepareMethod({
      ctx: observerCtx,
      method: '_qwen/session/sub_session_prepare/enable',
      conn: observerConn,
      id: 20,
      params: { sessionId: 'parent-1' },
      loopback: true,
    });
    await handleSessionMcpOrPrepareMethod({
      ctx: observerCtx,
      method: '_qwen/session/sub_session_prepare/disable',
      conn: observerConn,
      id: 21,
      params: { sessionId: 'parent-1' },
      loopback: true,
    });
    expect(sent[0]).toMatchObject({
      id: 20,
      error: { data: { httpStatus: 403, code: 'not_session_owner' } },
    });
    expect(sent[1]).toMatchObject({
      id: 21,
      error: { data: { httpStatus: 403, code: 'not_session_owner' } },
    });

    const ownerPrimaryBridge = {
      getSessionSummary: vi.fn((sid: string) => {
        if (sid === 'parent-1') return { sessionId: 'parent-1' };
        throw new Error('not on primary');
      }),
      getSessionOwnerClientId: vi.fn((psid: string) =>
        psid === 'parent-1' ? 'owner-1' : undefined,
      ),
    } as unknown as HttpAcpBridge;
    const ownerRegistry = {
      resolveLiveSessionOwner: vi.fn((sid: string) => {
        if (sid === 'child-2') {
          return {
            kind: 'found',
            runtime: {
              primary: false,
              trusted: true,
              bridge: secondaryBridge,
            },
          };
        }
        return { kind: 'not_found' };
      }),
    } as unknown as WorkspaceRegistry;

    const nonOwnerCtx: SessionMcpPrepareDispatchContext = {
      ...observerCtx,
      bridge: ownerPrimaryBridge,
      workspaceRegistry: ownerRegistry,
      sessionCtx: () => ({ clientId: 'observer-2' }),
    };
    await handleSessionMcpOrPrepareMethod({
      ctx: nonOwnerCtx,
      method: '_qwen/session/mcp/servers/add',
      conn: observerConn,
      id: 210,
      params: {
        sessionId: 'child-2',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    expect(sent.at(-1)).toMatchObject({
      id: 210,
      error: {
        data: {
          httpStatus: 403,
          errorKind: 'forbidden_session_client',
          code: 'forbidden_session_client',
        },
      },
    });
    expect(secondaryBridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();

    const ownerCtx: SessionMcpPrepareDispatchContext = {
      ...observerCtx,
      bridge: ownerPrimaryBridge,
      workspaceRegistry: ownerRegistry,
      sessionCtx: () => ({ clientId: 'owner-1' }),
    };
    await handleSessionMcpOrPrepareMethod({
      ctx: ownerCtx,
      method: '_qwen/session/mcp/servers/add',
      conn: observerConn,
      id: 22,
      params: {
        sessionId: 'child-2',
        name: 'browser',
        config: { command: 'node' },
      },
      loopback: true,
    });
    await handleSessionMcpOrPrepareMethod({
      ctx: ownerCtx,
      method: '_qwen/session/mcp/servers/remove',
      conn: observerConn,
      id: 23,
      params: { sessionId: 'child-2', name: 'browser' },
      loopback: true,
    });
    expect(secondaryBridge.addSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'child-2',
      'browser',
      { command: 'node' },
      'owner-1',
    );
    expect(secondaryBridge.removeSessionRuntimeMcpServer).toHaveBeenCalledWith(
      'child-2',
      'browser',
      'owner-1',
    );
    expect(replies).toHaveLength(2);
  });
});
