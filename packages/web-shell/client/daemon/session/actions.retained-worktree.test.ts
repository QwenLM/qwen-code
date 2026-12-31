/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  createActionsHarness,
  createMockSession,
} from '../../test/daemon-session-actions';

describe('retained worktree connection state', () => {
  it('clears a parked retained worktree when creating a workspace session', async () => {
    const nextSession = createMockSession('session-b');
    const { actions, getConnection } = createActionsHarness({
      connection: {
        status: 'error',
        sessionId: 'session-a',
        workspaceCwd: '/workspace',
        sessionContext: { kind: 'workspace', cwd: '/workspace' },
        retainedWorktree: {
          sessionId: 'session-a',
          workspaceCwd: '/workspace',
        },
      },
      createDetachedSession: vi.fn(async () => nextSession),
    });

    await actions.createSession({ workspaceCwd: '/workspace' });

    expect(getConnection()).toMatchObject({
      status: 'connected',
      sessionId: 'session-b',
      workspaceCwd: '/workspace',
    });
    expect(getConnection().retainedWorktree).toBeUndefined();
  });
});
