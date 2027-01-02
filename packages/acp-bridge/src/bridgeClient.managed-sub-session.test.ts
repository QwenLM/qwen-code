/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import { BridgeClient } from './bridgeClient.js';
import type {
  CreateSubSessionHandler,
  ResolveSubSessionWorkspaceHandler,
} from './bridgeOptions.js';

describe('BridgeClient — managed sub-session delegation', () => {
  const noFlow = () => {
    throw new Error('test: should not run');
  };

  function makeClient(
    onCreateSubSession: CreateSubSessionHandler,
    onResolveSubSessionWorkspace: ResolveSubSessionWorkspaceHandler,
  ) {
    return new BridgeClient(
      (() => undefined) as never,
      noFlow as never,
      { request: noFlow } as never,
      0,
      Infinity,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      onCreateSubSession,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      onResolveSubSessionWorkspace,
    );
  }

  const GEN = '11111111-1111-4111-8111-111111111111';

  it('rejects malformed managed: selectors and daemon + managed: combinations at the bridge boundary', async () => {
    const create = vi.fn(async () => ({ sessionId: 'ms_1' }));
    const resolve = vi.fn(async () => ({
      workspaceId: 'ws_1',
      workspaceCwd: 'managed:ws_1',
      workspaceGeneration: GEN,
      sameWorkspace: false,
      managedWorkspaceId: 'ws_1',
    }));
    const client = makeClient(create, resolve);

    for (const bad of ['managed:', 'managed:../escape', 'managed:a/b']) {
      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace, {
          callerSessionId: 'caller-1',
          workspace: bad,
        }),
      ).rejects.toThrow(/Invalid managed workspace target/);
      await expect(
        client.extMethod(SERVE_CONTROL_EXT_METHODS.createSubSession, {
          callerSessionId: 'caller-1',
          prompt: 'hello',
          completion: 'sent',
          workspace: bad,
          workspaceGeneration: GEN,
        }),
      ).rejects.toThrow(/Invalid managed workspace target/);
    }

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace, {
        callerSessionId: 'caller-1',
        workspace: 'managed:ws_1',
        daemon: 'devbox',
      }),
    ).rejects.toThrow(/cannot be combined/i);

    await expect(
      client.extMethod(SERVE_CONTROL_EXT_METHODS.createSubSession, {
        callerSessionId: 'caller-1',
        prompt: 'hello',
        completion: 'sent',
        workspace: 'managed:ws_1',
        workspaceGeneration: GEN,
        daemon: 'devbox',
      }),
    ).rejects.toThrow(/cannot be combined/i);

    expect(create).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('forwards managed workspace metadata on resolve and create responses', async () => {
    const create = vi.fn(async () => ({
      sessionId: 'ms_1',
      taskId: 'ms_1:mt_1',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedTurnId: 'mt_1',
      result: 'ok',
      stopReason: 'end_turn',
    }));
    const resolve = vi.fn(async () => ({
      workspaceId: 'ws_alpha',
      workspaceCwd: 'managed:ws_alpha',
      workspaceGeneration: GEN,
      sameWorkspace: false,
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedApprovalMode: 'default',
    }));
    const client = makeClient(create, resolve);

    const binding = await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace,
      {
        callerSessionId: 'caller-1',
        workspace: 'managed:ws_alpha',
      },
    );
    expect(binding).toEqual({
      workspaceId: 'ws_alpha',
      workspaceCwd: 'managed:ws_alpha',
      workspaceGeneration: GEN,
      sameWorkspace: false,
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedApprovalMode: 'default',
    });

    await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace,
      {
        callerSessionId: 'caller-1',
        workspace: 'managed:ws_alpha',
        sessionId: 'ms_1',
      },
    );
    expect(resolve).toHaveBeenLastCalledWith(
      'caller-1',
      'managed:ws_alpha',
      undefined,
      'ms_1',
    );
    const result = await client.extMethod(
      SERVE_CONTROL_EXT_METHODS.createSubSession,
      {
        callerSessionId: 'caller-1',
        prompt: 'run',
        completion: 'first-turn',
        workspace: 'managed:ws_alpha',
        workspaceGeneration: GEN,
        idempotencyKey: 'call-1',
      },
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ idempotencyKey: 'call-1' }),
    );
    expect(result).toEqual({
      sessionId: 'ms_1',
      taskId: 'ms_1:mt_1',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha',
      managedTurnId: 'mt_1',
      result: 'ok',
      stopReason: 'end_turn',
    });
  });
});
