/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  RestoreInProgressError,
  SessionNotFoundError,
} from '../bridgeErrors.js';
import { makeBridge, WS_A } from '../internal/testUtils.js';

describe('AcpSessionBridge.reservePrivateSession', () => {
  it('enforces exclusive ownership, exposes ready summaries, blocks ordinary routes and closes on shutdown', async () => {
    const lifecycle: Array<{ type: string; sessionId: string }> = [];
    const bridge = makeBridge({
      boundWorkspace: WS_A,
      sessionScope: 'thread',
      sessionLifecycle: (event) => lifecycle.push(event),
    });
    const sessionId = '11111111-1111-4111-8111-111111111111';
    let busy = false;
    let closed = false;
    const holder = { release: () => {} };
    const close = vi.fn(async () => {
      closed = true;
      holder.release();
    });
    const slot = bridge.reservePrivateSession!(sessionId, WS_A, 'spawn', close);
    holder.release = () => slot.release();
    expect(bridge.hasSessionOrPendingRegistration(sessionId)).toBe(true);
    expect(bridge.listWorkspaceSessions(WS_A)).toEqual([]);
    expect(() => bridge.getSessionSummary(sessionId)).toThrow(
      SessionNotFoundError,
    );
    await expect(
      bridge.resumeSession({ sessionId, workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);
    await expect(
      bridge.loadSession({ sessionId, workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);
    await expect(
      bridge.spawnOrAttach({ sessionId, workspaceCwd: WS_A }),
    ).rejects.toBeInstanceOf(RestoreInProgressError);
    expect(() =>
      bridge.reservePrivateSession!(sessionId, WS_A, 'resume', async () => {}),
    ).toThrow();
    slot.publish(
      '22222222-2222-4222-8222-222222222222',
      '2026-12-22T00:00:00.000Z',
      () => busy,
    );
    expect(bridge.getSessionSummary(sessionId)).toMatchObject({
      sessionId,
      workspaceCwd: WS_A,
      sourceType: 'inbox-agent',
      sourceId: '22222222-2222-4222-8222-222222222222',
      hasActivePrompt: false,
      activeWorkState: 'idle',
    });
    busy = true;
    expect(bridge.getSessionSummary(sessionId)).toMatchObject({
      hasActivePrompt: true,
      activeWorkState: 'active',
    });
    expect(bridge.listWorkspaceSessions(WS_A).map((s) => s.sessionId)).toEqual([
      sessionId,
    ]);
    expect(bridge.listWorkspaceSessions('/tmp/other-ws')).toEqual([]);
    await bridge.shutdown();
    expect(closed).toBe(true);
    expect(close).toHaveBeenCalledOnce();
    expect(bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
    expect(lifecycle.map((e) => e.type)).toEqual(['registered', 'removed']);
  });
});
