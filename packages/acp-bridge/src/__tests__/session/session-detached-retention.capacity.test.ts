/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { BridgeSession } from '../../bridgeTypes.js';
import {
  MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS,
  MAX_DETACHED_RETAINED_SESSIONS,
  MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS,
  deriveAdaptiveMaxDetachedRetainedSessions,
  resolveMaxDetachedRetainedSessions,
} from '../../session-detached-retention.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

function sessionIdFor(index: number): string {
  return `80000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

describe('detached retention capacity resolution', () => {
  it('derives adaptive cap clamped to [4, 16] from maxSessions', () => {
    expect(MIN_ADAPTIVE_DETACHED_RETAINED_SESSIONS).toBe(4);
    expect(MAX_ADAPTIVE_DETACHED_RETAINED_SESSIONS).toBe(16);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(1)).toBe(4);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(8)).toBe(4);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(16)).toBe(4);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(20)).toBe(5);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(32)).toBe(8);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(64)).toBe(16);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(128)).toBe(16);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(0)).toBe(16);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(Infinity)).toBe(16);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(Number.NaN)).toBe(4);
    expect(
      deriveAdaptiveMaxDetachedRetainedSessions(Number.NEGATIVE_INFINITY),
    ).toBe(4);
    expect(deriveAdaptiveMaxDetachedRetainedSessions(-10)).toBe(4);
  });

  it('keeps legacy cap of 4 when bare embedder omits both cap and maxSessions', () => {
    expect(resolveMaxDetachedRetainedSessions(undefined)).toBe(
      MAX_DETACHED_RETAINED_SESSIONS,
    );
    expect(
      resolveMaxDetachedRetainedSessions(undefined, { maxSessions: 128 }),
    ).toBe(MAX_DETACHED_RETAINED_SESSIONS);
  });

  it('adapts when maxSessions is explicitly configured or adaptiveWhenUnset is true', () => {
    expect(
      resolveMaxDetachedRetainedSessions(undefined, {
        maxSessions: 64,
        configuredMaxSessions: 64,
      }),
    ).toBe(16);
    expect(
      resolveMaxDetachedRetainedSessions(undefined, {
        maxSessions: 32,
        configuredMaxSessions: 32,
      }),
    ).toBe(8);
    expect(
      resolveMaxDetachedRetainedSessions(undefined, {
        maxSessions: 128,
        adaptiveWhenUnset: true,
      }),
    ).toBe(16);
  });

  it('honors explicit overrides including 0 and Infinity and rejects invalid values', () => {
    expect(resolveMaxDetachedRetainedSessions(0)).toBe(0);
    expect(resolveMaxDetachedRetainedSessions(1)).toBe(1);
    expect(resolveMaxDetachedRetainedSessions(10)).toBe(10);
    expect(resolveMaxDetachedRetainedSessions(Infinity)).toBe(Infinity);
    for (const invalid of [-1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY]) {
      expect(() => resolveMaxDetachedRetainedSessions(invalid)).toThrow(
        TypeError,
      );
    }
  });

  it('keeps session-attach-tuning zero-dependency so serve startup/validation does not pull core or child_process', () => {
    const sourcePath = fileURLToPath(
      new URL('../../session-attach-tuning.ts', import.meta.url),
    );
    const source = fs.readFileSync(sourcePath, 'utf8');
    expect(source).not.toMatch(/^\s*import\s+/mu);
    expect(source).not.toMatch(/^\s*export\b[^;]*?\bfrom\s*['"]/mu);
    expect(source).not.toMatch(/\bimport\s*\(/u);
    expect(source).not.toMatch(/require\s*\(/u);
  });
});

describe('detached session retention configurable capacity', () => {
  it('adaptively retains 16 detached sessions at maxSessions=64 and closes the 17th', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 64,
      sessionPromptSettledCloseGraceMs: 300_000,
    });
    try {
      const sessions: BridgeSession[] = [];
      for (let i = 0; i < 17; i++) {
        const s = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: sessionIdFor(i),
        });
        await bridge.detachClient(s.sessionId, s.clientId);
        sessions.push(s);
      }

      expect(bridge.sessionCount).toBe(16);
      expect(() => bridge.getSessionSummary(sessions[16]!.sessionId)).toThrow();
      for (const retained of sessions.slice(0, 16)) {
        const warm = await bridge.loadSession({
          sessionId: retained.sessionId,
          workspaceCwd: WS_A,
        });
        expect(warm.attached).toBe(true);
        await bridge.detachClient(retained.sessionId, warm.clientId);
      }
      expect(bridge.sessionCount).toBe(16);
    } finally {
      await bridge.shutdown();
    }
  });

  it('respects explicit maxDetachedRetainedSessions=0 by closing immediately on detach', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 64,
      sessionPromptSettledCloseGraceMs: 300_000,
      maxDetachedRetainedSessions: 0,
    });
    try {
      const s = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: sessionIdFor(100),
      });
      await bridge.sendPrompt(s.sessionId, {
        sessionId: s.sessionId,
        prompt: [{ type: 'text', text: 'settle' }],
      });
      await bridge.detachClient(s.sessionId, s.clientId);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('releases capacity slots on explicit close, reattach, expiry, pressure, and shutdown without child leaks', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 64,
      sessionPromptSettledCloseGraceMs: 300_000,
      maxDetachedRetainedSessions: 6,
    });
    try {
      const retained: BridgeSession[] = [];
      for (let i = 0; i < 6; i++) {
        const s = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: sessionIdFor(200 + i),
        });
        await bridge.detachClient(s.sessionId, s.clientId);
        retained.push(s);
      }
      expect(bridge.sessionCount).toBe(6);

      // 7th closes immediately while all 6 slots are full.
      const overflow = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: sessionIdFor(206),
      });
      await bridge.detachClient(overflow.sessionId, overflow.clientId);
      expect(bridge.sessionCount).toBe(6);
      expect(() => bridge.getSessionSummary(overflow.sessionId)).toThrow();

      // Explicit close frees one slot for a newly detached session.
      await bridge.closeSession(retained[0]!.sessionId);
      expect(bridge.sessionCount).toBe(5);
      const replacement = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: sessionIdFor(207),
      });
      await bridge.detachClient(replacement.sessionId, replacement.clientId);
      expect(bridge.sessionCount).toBe(6);

      // Reattaching one retained session frees a slot while attached.
      const reattached = await bridge.loadSession({
        sessionId: retained[1]!.sessionId,
        workspaceCwd: WS_A,
      });
      expect(reattached.attached).toBe(true);
      const seventhWhileOneAttached = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: sessionIdFor(208),
      });
      await bridge.detachClient(
        seventhWhileOneAttached.sessionId,
        seventhWhileOneAttached.clientId,
      );
      // 1 attached + 6 detached-retained = 7 live sessions.
      expect(bridge.sessionCount).toBe(7);

      // Memory pressure reclaims all 6 detached sessions, sparing the attached one.
      await bridge.releaseDetachedRetainedSessions!();
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(reattached.sessionId).clientCount).toBe(
        1,
      );

      // Detach the remaining session and confirm the 5-minute grace closes it cleanly.
      await bridge.detachClient(reattached.sessionId, reattached.clientId);
      await vi.advanceTimersByTimeAsync(299_000);
      expect(bridge.sessionCount).toBe(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
    expect(handle.killed).toBe(true);
    expect(bridge.isChannelLive()).toBe(false);
  });

  it('rejects invalid maxDetachedRetainedSessions at bridge construction', () => {
    expect(() =>
      makeBridge({
        channelFactory: async () => makeChannel().channel,
        maxDetachedRetainedSessions: -2,
      }),
    ).toThrow(TypeError);
  });
});
