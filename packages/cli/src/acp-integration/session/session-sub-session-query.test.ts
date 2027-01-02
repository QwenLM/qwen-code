/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  setupSessionTests,
  mockConfig,
  mockClient,
  mockLlmClient,
  mockToolRegistry,
} from './__tests__/session-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { registerCreateSubSessionTool } from './Session.js';

describe('Session — sub-session query and deferred tool registration', () => {
  setupSessionTests();

  it('keeps Managed approval metadata, invocation identity and the admitted turn', async () => {
    const [spawn, resolve] = vi.mocked(mockConfig.setSubSessionSpawner).mock
      .calls[0];
    const managed = {
      managedWorkspaceId: 'ws',
      managedWorkspaceDisplayName: 'Alpha',
    };
    const binding = {
      ...managed,
      workspaceId: 'ws',
      workspaceCwd: 'managed:ws',
      workspaceGeneration: '44444444-4444-4444-8444-44444444444d',
      sameWorkspace: false,
      managedApprovalMode: 'default',
    };
    const result = { ...managed, sessionId: 'ms_1', managedTurnId: 'mt_1' };
    const ext = vi.mocked(mockClient.extMethod);
    ext.mockResolvedValueOnce(binding).mockResolvedValueOnce(result);
    await expect(resolve!('managed:ws')).resolves.toEqual(binding);
    await expect(
      spawn!({
        workspace: 'managed:ws',
        workspaceGeneration: binding.workspaceGeneration,
        prompt: 'p',
        completion: 'sent',
        idempotencyKey: 'call-1',
      }),
    ).resolves.toEqual(result);
    expect(ext).toHaveBeenLastCalledWith(
      SERVE_CONTROL_EXT_METHODS.createSubSession,
      expect.objectContaining({ idempotencyKey: 'call-1' }),
    );
  });

  it('returns the per-prompt task id alongside worktree metadata', async () => {
    const spawn = vi.mocked(mockConfig.setSubSessionSpawner).mock.calls[0][0];
    const result = {
      sessionId: 'worker',
      taskId: 'prompt-2',
      worktreePath: '/repo/.qwen/worktrees/task',
    };
    vi.mocked(mockClient.extMethod).mockResolvedValueOnce(result);
    await expect(spawn?.({ prompt: 'p', completion: 'sent' })).resolves.toEqual(
      result,
    );
  });

  it('binds queries to the current caller, aborts immediately, and cancels the daemon wait', async () => {
    const query = vi.mocked(mockConfig.setSubSessionQuerier).mock.calls[0][0];
    const controller = new AbortController();
    const ext = vi.mocked(mockClient.extMethod);
    let rejectQuery!: (err: Error) => void;
    ext.mockReturnValueOnce(
      new Promise<Record<string, unknown>>((_resolve, reject) => {
        rejectQuery = reject;
      }),
    );
    const params = {
      taskIds: ['t'],
      mode: 'all' as const,
      timeoutMs: 30000,
      callerSessionId: 'forged',
    };
    const pending = query?.(params, controller.signal);
    const requestId = ext.mock.lastCall?.[1]?.['requestId'];
    expect(requestId).toBeTypeOf('string');
    expect(ext).toHaveBeenLastCalledWith(
      SERVE_CONTROL_EXT_METHODS.querySubSessions,
      {
        ...params,
        callerSessionId: 'test-session-id',
        requestId,
      },
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      controller.abort();
      await expect(pending).rejects.toBe(controller.signal.reason);
      expect(ext).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery,
        {
          callerSessionId: 'test-session-id',
          requestId,
        },
      );
      // A late daemon rejection stays handled by the race itself; asserted as
      // a property, not as a witness for any particular guard.
      rejectQuery(new Error('Aborted on daemon'));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('registers query tools independently, honors permissions, and refreshes startup reminder after setTools', async () => {
    mockConfig.getSubSessionQuerier = vi.fn().mockReturnValue(vi.fn());
    mockConfig.getPermissionManager = vi.fn().mockReturnValue({
      getToolRegistrationStatus: (name: string) =>
        name === 'list_sub_sessions' ? 'registered' : 'deferred',
    });
    await registerCreateSubSessionTool(mockConfig);
    expect(mockToolRegistry.registerTool).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'list_sub_sessions' }),
    );
    expect(
      mockToolRegistry.registerPermissionDeferredFactory,
    ).toHaveBeenCalledWith('wait_sub_sessions', expect.any(Function));
    expect(mockToolRegistry.revealDeferredTool).not.toHaveBeenCalled();
    expect(mockLlmClient.setTools).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.refreshStartupContextReminder).toHaveBeenCalledTimes(
      1,
    );
    expect(mockLlmClient.refreshSystemInstruction).toHaveBeenCalledTimes(1);
    expect(mockLlmClient.setTools.mock.invocationCallOrder[0]).toBeLessThan(
      mockLlmClient.refreshStartupContextReminder.mock.invocationCallOrder[0],
    );
    expect(mockLlmClient.setTools.mock.invocationCallOrder[0]).toBeLessThan(
      mockLlmClient.refreshSystemInstruction.mock.invocationCallOrder[0],
    );
  });

  it('defers setTools and prompt refreshes together when deferSetTools is true', async () => {
    mockConfig.getSubSessionSpawner = vi.fn().mockReturnValue(vi.fn());
    mockConfig.getPermissionManager = vi.fn().mockReturnValue(null);

    const changed = await registerCreateSubSessionTool(mockConfig, {
      deferSetTools: true,
    });

    expect(changed).toBe(true);
    expect(mockLlmClient.setTools).not.toHaveBeenCalled();
    expect(mockLlmClient.refreshStartupContextReminder).not.toHaveBeenCalled();
    expect(mockLlmClient.refreshSystemInstruction).not.toHaveBeenCalled();
  });
});
