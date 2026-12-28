/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  request,
  createServeApp,
  fakeBridge,
  baseOpts,
  WS_BOUND,
} from './__tests__/server-test-fixture.js';
import { describe, it, expect, vi } from 'vitest';

describe('GET /scheduled-tasks', () => {
  it('asks the bridge for a wakeup status once per live session', async () => {
    const bridge = fakeBridge({
      listImpl: () => [
        {
          sessionId: 'loop-a',
          workspaceCwd: WS_BOUND,
          createdAt: '2026-01-01T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
        {
          sessionId: 'loop-b',
          workspaceCwd: WS_BOUND,
          createdAt: '2026-01-01T00:00:00.000Z',
          clientCount: 1,
          hasActivePrompt: false,
        },
      ],
    });
    const getWakeup = vi.fn(async (sessionId: string) =>
      sessionId === 'loop-a'
        ? {
            v: 1 as const,
            sessionId,
            pendingWakeup: {
              id: 'lw-1',
              fireAtMs: 1_700_000_060_000,
              createdAt: 1_700_000_000_000,
              prompt: 'check the docker slot',
            },
          }
        : { v: 1 as const, sessionId, pendingWakeup: null },
    );
    bridge.getSessionWakeupStatus = getWakeup;
    const app = createServeApp(
      { ...baseOpts, workspace: WS_BOUND },
      undefined,
      { bridge, primaryWorkspaceTrusted: true },
    );
    const res = await request(app)
      .get('/scheduled-tasks')
      .set('Host', `127.0.0.1:${baseOpts.port}`);
    expect(res.status).toBe(200);
    // The daemon asks each live session for its pending wakeup exactly once.
    expect(getWakeup).toHaveBeenCalledTimes(2);
    expect(getWakeup).toHaveBeenCalledWith('loop-a');
    expect(getWakeup).toHaveBeenCalledWith('loop-b');
    // Only sessions with a pending wakeup appear in the response.
    expect(res.body.wakeups).toEqual([
      {
        sessionId: 'loop-a',
        fireAtMs: 1_700_000_060_000,
        createdAt: 1_700_000_000_000,
        prompt: 'check the docker slot',
      },
    ]);
  });
});
