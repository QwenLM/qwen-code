/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mockConnectionState } from './__tests__/acp-agent-mocks.js';
import {
  setupSessionMocks,
  bootAcpAgent,
} from './__tests__/acp-agent-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVE_STATUS_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { QWEN_CODE_SERVE_ENV } from '@qwen-code/settings/config/acp-channel-fallback.js';

const { mockBindShellSession, mockSampleShellRoots } = vi.hoisted(() => ({
  mockBindShellSession: vi.fn(),
  mockSampleShellRoots: vi.fn(
    (
      _resolve: (sessionId: string) => object | undefined,
    ): Array<{ sessionId: string; agentId: string | null; pid: number }> => [],
  ),
}));
vi.mock('@qwen-code/qwen-code-core/services/shell-root-samples.js', () => ({
  bindShellSession: mockBindShellSession,
  sampleShellRoots: mockSampleShellRoots,
}));

describe('acp shell session ownership', () => {
  afterEach(() => {
    delete process.env[QWEN_CODE_SERVE_ENV];
    vi.clearAllMocks();
  });

  it('binds each published session config to its session id', async () => {
    process.env[QWEN_CODE_SERVE_ENV] = '1';
    const innerConfig = await setupSessionMocks('shell-owner-session');
    const { agent, agentPromise } = await bootAcpAgent();
    const response = (await agent.newSession({
      cwd: '/tmp',
      mcpServers: [],
    })) as { sessionId: string };
    expect(mockBindShellSession).toHaveBeenCalledTimes(1);
    expect(mockBindShellSession).toHaveBeenCalledWith(
      innerConfig,
      response.sessionId,
    );
    const roots = [{ sessionId: response.sessionId, agentId: null, pid: 4242 }];
    mockSampleShellRoots.mockImplementation((resolve) => {
      expect(resolve(response.sessionId)).toBe(innerConfig);
      return roots;
    });
    const resource = await agent.extMethod(
      SERVE_STATUS_EXT_METHODS.workspaceResource,
      { cwd: '/tmp' },
    );
    expect(mockSampleShellRoots).toHaveBeenCalledTimes(1);
    expect(resource['shellRoots']).toEqual(roots);
    mockConnectionState.resolve();
    await agentPromise;
  });
});
