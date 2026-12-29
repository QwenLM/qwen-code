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
import { QWEN_CODE_SERVE_ENV } from '@qwen-code/settings/config/acp-channel-fallback.js';

const { mockBindShellSession, mockSampleShellRoots } = vi.hoisted(() => ({
  mockBindShellSession: vi.fn(),
  mockSampleShellRoots: vi.fn(() => []),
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
    mockConnectionState.resolve();
    await agentPromise;
  });
});
