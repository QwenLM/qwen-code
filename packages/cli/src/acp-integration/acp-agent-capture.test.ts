/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  lastSessionMock,
  mockConfig,
  setupSessionMocks,
  bootAcpAgent,
} from './__tests__/acp-agent-fixture.js';
import { expect, it, vi } from 'vitest';
import {
  SERVE_CONTROL_EXT_METHODS,
  SERVE_STATUS_EXT_METHODS,
} from '@qwen-code/acp-bridge/status';
import {
  getWorkflowTaskMutationKey,
  tryWithWorkflowTaskMutation,
  type Config,
} from '@qwen-code/qwen-code-core';

it.each(['bootstrap', 'session'])(
  'does not advertise capture on constrained %s hosts',
  async (scope) => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const config = await setupSessionMocks(sessionId);
    config.isWorkflowsEnabled.mockReturnValue(true);
    const { agent, agentPromise } = await bootAcpAgent();
    try {
      await agent.newSession({ cwd: '/tmp', mcpServers: [] });
      lastSessionMock!.buildAvailableCommandsSnapshot.mockResolvedValue({
        availableCommands: [],
        availableSkills: [],
      });
      const host = scope === 'bootstrap' ? mockConfig : config;
      for (const getter of [
        'getExecutionEnvironment',
        'getShellExecutionSandbox',
      ]) {
        Object.assign(host, { [getter]: () => ({}) });
        await expect(
          agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
            sessionId,
          }),
        ).resolves.toMatchObject({
          workflowsEnabled: true,
          workflowToolFeatures: { captureRun: false, saveCopy: false },
        });
        Object.assign(host, { [getter]: () => undefined });
      }
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  },
);

it('checks workflow controls before reading the owning session run', async () => {
  const sessionId = '11111111-1111-1111-1111-111111111111';
  const config = await setupSessionMocks(sessionId);
  const get = vi.fn(() => ({
    runId: 'wf_abc',
    parentSessionId: sessionId,
    status: 'completed',
    script: 'return 1;',
    args: 'private',
  }));
  const registry = { get };
  Object.assign(config, { getWorkflowRunRegistry: () => registry });
  const { agent, agentPromise } = await bootAcpAgent();
  try {
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    const request = (action: string) =>
      agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionWorkflowTaskAction, {
        sessionId,
        taskId: 'wf_abc',
        action,
      });
    config.isWorkflowsEnabled.mockReturnValue(false);
    await expect(request('preview-run')).resolves.toEqual({ changed: false });
    await expect(request('save-run')).resolves.toEqual({ changed: false });
    expect(get).not.toHaveBeenCalled();
    config.isWorkflowsEnabled.mockReturnValue(true);
    config.isTrustedFolder.mockReturnValue(false);
    lastSessionMock!.buildAvailableCommandsSnapshot.mockResolvedValue({
      availableCommands: [],
      availableSkills: [],
    });
    await expect(
      agent.extMethod(SERVE_STATUS_EXT_METHODS.sessionSupportedCommands, {
        sessionId,
      }),
    ).resolves.toMatchObject({
      workflowsEnabled: true,
      workflowToolFeatures: { captureRun: false, saveCopy: false },
    });
    await expect(request('preview-run')).resolves.toEqual({ changed: false });
    await expect(request('save-run')).resolves.toEqual({ changed: false });
    expect(get).not.toHaveBeenCalled();
    config.isTrustedFolder.mockReturnValue(true);
    const key = getWorkflowTaskMutationKey(
      config as unknown as Config,
      'wf_abc',
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holder = tryWithWorkflowTaskMutation(key, () => blocked);
    try {
      await expect(request('preview-run')).resolves.toEqual({ changed: false });
      await expect(request('save-run')).resolves.toEqual({ changed: false });
      expect(get).not.toHaveBeenCalled();
    } finally {
      release();
      expect((await holder).acquired).toBe(true);
    }
    await expect(request('preview-run')).resolves.toEqual({
      changed: false,
      preview: { script: 'return 1;', digest: expect.any(String) },
    });
    await expect(request('save-run')).resolves.toEqual({ changed: false });
  } finally {
    mockConnectionState.resolve();
    await agentPromise;
  }
});
