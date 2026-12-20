/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  CurrentSessionScheduledTaskCreateInfo,
  CurrentSessionScheduledTaskCreateResult,
} from '../../bridgeOptions.js';
import { SERVE_CONTROL_EXT_METHODS } from '../../status.js';
import { makeClient } from '../../internal/bridge-client-test-fixtures.js';

describe('BridgeClient — native watch update dispatch', () => {
  const request = {
    callerSessionId: 'session-1',
    promptId: 'prompt-1',
    cron: '5 9 * * *',
    prompt: 'continue the work',
    recurring: true,
  };

  function makeCurrentSessionClient(
    overrides: Record<string, unknown> = {},
    ownsSession: (sessionId: string) => boolean = () => true,
  ) {
    const entry = {
      sessionId: 'session-1',
      workspaceCwd: '/workspace',
      effectiveCwd: '/workspace',
      promptActive: true,
      activePromptId: 'prompt-1',
      ...overrides,
    };
    const handler = vi.fn(
      async (
        _info: CurrentSessionScheduledTaskCreateInfo,
      ): Promise<CurrentSessionScheduledTaskCreateResult> => ({
        id: 'cron-1',
        cron: request.cron,
      }),
    );
    const updateWatch = vi
      .fn<
        NonNullable<
          import('../../bridgeOptions.js').BridgeOptions['onUpdateAutofixWatch']
        >
      >()
      .mockResolvedValue(undefined);
    const client = makeClient(undefined, undefined, {
      resolveEntry: (sessionId) =>
        sessionId === entry.sessionId ? entry : undefined,
      ownsSession,
      handler,
      updateWatch,
    });
    return { client, entry, handler, updateWatch };
  }

  it('binds native watch updates to the active caller without forwarding cron payloads', async () => {
    const { client, entry, handler, updateWatch } = makeCurrentSessionClient();
    const method = SERVE_CONTROL_EXT_METHODS.updateAutofixWatch;
    const watch = {
      action: 'register',
      prUrl: 'https://github.com/o/r/pull/1',
      task: 'feedc0ffee12',
      autonomous: false,
    };
    const params = { ...request, ...watch };
    await expect(
      makeCurrentSessionClient({}, () => false).client.extMethod(
        method,
        params,
      ),
    ).rejects.toThrow();
    await expect(
      client.extMethod(method, { ...params, promptId: 'stale' }),
    ).rejects.toThrow();
    await expect(
      client.extMethod(method, { ...params, task: 'bad' }),
    ).rejects.toThrow();
    expect(updateWatch).not.toHaveBeenCalled();
    await expect(client.extMethod(method, params)).resolves.toEqual({
      ok: true,
      task: watch.task,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(updateWatch).toHaveBeenCalledWith({
      ...watch,
      callerSessionId: entry.sessionId,
      assertCallerPromptActive: expect.any(Function),
    });
    entry.promptActive = false;
    expect(updateWatch.mock.calls[0]![0].assertCallerPromptActive).toThrow();
  });
});
