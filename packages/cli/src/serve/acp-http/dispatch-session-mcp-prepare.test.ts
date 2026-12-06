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
    maxNameLength: 256,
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
        data: { httpStatus: 503, code: 'workspace_runtime_unavailable' },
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
        data: { httpStatus: 500, code: 'ambiguous_session_owner' },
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
        data: { httpStatus: 404, code: 'session_not_found' },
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
        data: { httpStatus: 403, code: 'untrusted_workspace' },
      },
    });
    expect(secondaryBridge.addSessionRuntimeMcpServer).not.toHaveBeenCalled();
  });
});
