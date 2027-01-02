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

  it('tracks private activity, coverage, admission release, and live-summary revisions', async () => {
    let now = 1_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let admissions = 0;
      let releases = 0;
      const bridge = makeBridge({
        boundWorkspace: WS_A,
        sessionScope: 'thread',
        freshSessionAdmission: () => {
          admissions += 1;
          return {
            release: () => {
              releases += 1;
            },
          };
        },
      });
      const sessionId = '33333333-3333-4333-8333-333333333333';
      let busy = false;
      const slot = bridge.reservePrivateSession!(
        sessionId,
        WS_A,
        'spawn',
        async () => {},
      );
      expect(admissions).toBe(1);
      expect(bridge.sessionCount).toBe(0);
      const v0 = bridge.getLiveSessionSummaryVersion!(WS_A);
      expect(v0).toMatchObject({ revision: 0, workspaceMatched: true });
      slot.publish(
        '44444444-4444-4444-8444-444444444444',
        '2026-12-22T00:00:00.000Z',
        () => busy,
      );
      expect(releases).toBe(1);
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getDaemonStatusSnapshot()).toMatchObject({
        sessionCount: 1,
        privateSessionCount: 1,
      });
      const v1 = bridge.getLiveSessionSummaryVersion!(WS_A);
      expect(v1.revision).toBeGreaterThan(v0.revision);
      expect(bridge.activePromptCount).toBe(0);
      expect(bridge.activeWork).toBe(false);
      expect(bridge.activeWorkCoverage).toMatchObject({
        total: 1,
        covered: 1,
        onNegotiatedChannel: 0,
        oldestCoveredReportAt: null,
      });
      expect(bridge.lastActivityAt).toBe(1_000);
      now = 2_000;
      busy = true;
      slot.markActivityChanged();
      expect(bridge.activePromptCount).toBe(1);
      expect(bridge.activeWork).toBe(true);
      expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork).toBe(
        true,
      );
      expect(bridge.lastActivityAt).toBe(2_000);
      expect(bridge.getSessionSummary(sessionId)).toMatchObject({
        hasActivePrompt: true,
        activeWorkState: 'active',
      });
      const v2 = bridge.getLiveSessionSummaryVersion!(WS_A);
      expect(v2.revision).toBeGreaterThan(v1.revision);
      now = 3_000;
      busy = false;
      slot.markActivityChanged();
      expect(bridge.activePromptCount).toBe(0);
      expect(bridge.activeWork).toBe(false);
      expect(bridge.getWorkspaceRuntimeLifecycleSnapshot!().activeWork).toBe(
        false,
      );
      expect(bridge.lastActivityAt).toBe(3_000);
      const v3 = bridge.getLiveSessionSummaryVersion!(WS_A);
      expect(v3.revision).toBeGreaterThan(v2.revision);
      slot.release();
      expect(releases).toBe(1);
      expect(bridge.sessionCount).toBe(0);
      expect(bridge.activePromptCount).toBe(0);
      expect(bridge.activeWork).toBe(false);
      expect(bridge.activeWorkCoverage).toMatchObject({
        total: 0,
        covered: 0,
        onNegotiatedChannel: 0,
      });
      const snapshot = bridge.getDaemonStatusSnapshot();
      expect(snapshot.sessionCount).toBe(0);
      expect(snapshot.privateSessionCount).toBe(0);
      const v4 = bridge.getLiveSessionSummaryVersion!(WS_A);
      expect(v4.revision).toBeGreaterThan(v3.revision);
      expect(bridge.hasSessionOrPendingRegistration(sessionId)).toBe(false);
      slot.markActivityChanged();
      expect(bridge.lastActivityAt).toBe(3_000);
      await bridge.shutdown();
    } finally {
      clock.mockRestore();
    }
  });

  it('omits reservePrivateSession when paired execution engines are configured', async () => {
    const bridge = makeBridge({
      boundWorkspace: WS_A,
      sessionScope: 'thread',
      executionEngines: {
        legacy: async () => {
          throw new Error('unused');
        },
        managed: async () => {
          throw new Error('unused');
        },
        select: () => 'managed',
      },
    });
    expect(bridge.reservePrivateSession).toBeUndefined();
    await bridge.shutdown();
  });
});
