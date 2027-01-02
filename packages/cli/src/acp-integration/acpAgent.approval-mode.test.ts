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
import { describe, it, expect, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';

describe('sessionApprovalMode explicit choice', () => {
  it('records a spawn/attach default as an operator-chosen mode', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    let approvalMode = 'auto';
    let explicitlyChosen = false;
    const markApprovalModeExplicitlyChosen = vi.fn(() => {
      explicitlyChosen = true;
    });
    Object.assign(innerConfig, {
      getApprovalMode: vi.fn(() => approvalMode),
      setApprovalMode: vi.fn((mode: string) => {
        approvalMode = mode;
      }),
      markApprovalModeExplicitlyChosen,
      isApprovalModeExplicitlyChosen: vi.fn(() => explicitlyChosen),
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'default',
        }),
      ).resolves.toEqual({ previous: 'auto', current: 'default' });
      expect(markApprovalModeExplicitlyChosen).toHaveBeenCalled();
      expect(explicitlyChosen).toBe(true);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });

  it('does not record a choice when the trust gate rejects the mode', async () => {
    const sessionId = '11111111-1111-1111-1111-111111111111';
    const innerConfig = await setupSessionMocks(sessionId);
    let explicitlyChosen = false;
    const markApprovalModeExplicitlyChosen = vi.fn(() => {
      explicitlyChosen = true;
    });
    Object.assign(innerConfig, {
      getApprovalMode: vi.fn().mockReturnValue('default'),
      setApprovalMode: vi.fn(() => {
        const err = new Error('untrusted folder');
        err.name = 'TrustGateError';
        throw err;
      }),
      markApprovalModeExplicitlyChosen,
    });
    const { agent, agentPromise } = await bootAcpAgent();
    await agent.newSession({ cwd: '/tmp', mcpServers: [] });
    try {
      await expect(
        agent.extMethod(SERVE_CONTROL_EXT_METHODS.sessionApprovalMode, {
          sessionId,
          mode: 'yolo',
        }),
      ).rejects.toThrow('untrusted folder');
      expect(markApprovalModeExplicitlyChosen).not.toHaveBeenCalled();
      expect(explicitlyChosen).toBe(false);
    } finally {
      mockConnectionState.resolve();
      await agentPromise;
    }
  });
});
