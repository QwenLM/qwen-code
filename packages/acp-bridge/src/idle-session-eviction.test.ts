/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type {
  InitializeResponse,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import {
  RestoreInProgressError,
  SessionLimitExceededError,
  TotalSessionLimitExceededError,
} from './bridgeErrors.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import type { ChannelFactory } from './channel.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  type AcpSessionBridge,
} from './bridgeTypes.js';
import {
  DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
  getIdleEvictionLastActiveAt,
  parseMaxSessions,
  resolveEffectiveIdleEvictionMinIdleMs,
  selectOldestIdleEvictionCandidate,
  type IdleEvictionCandidateSnapshot,
} from './idle-session-eviction.js';
import { makeBridge, makeChannel, WS_A } from './internal/testUtils.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function activeWorkInitializeResponse(): InitializeResponse {
  return {
    protocolVersion: PROTOCOL_VERSION,
    agentInfo: { name: 'active-work-agent', version: '0' },
    authMethods: [],
    agentCapabilities: {},
    _meta: {
      [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
        v: ACTIVE_WORK_HEARTBEAT_VERSION,
        intervalMs: ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
        categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
      },
    },
  };
}

function openSseSubscription(
  bridge: AcpSessionBridge,
  sessionId: string,
): { close(): Promise<void> } {
  const iter = bridge.subscribeEvents(sessionId)[Symbol.asyncIterator]();
  const pending = iter.next().catch(() => undefined);
  return {
    async close() {
      await iter.return?.();
      await pending;
    },
  };
}

describe('idle-session-eviction helpers', () => {
  it('validates maxSessions bounds and unlimited forms', () => {
    expect(parseMaxSessions(undefined, 32)).toBe(32);
    expect(parseMaxSessions(0, 32)).toBe(Infinity);
    expect(parseMaxSessions(Infinity, 32)).toBe(Infinity);
    expect(parseMaxSessions(8, 32)).toBe(8);
    expect(() => parseMaxSessions(NaN, 32)).toThrow(/maxSessions: NaN/);
    expect(() => parseMaxSessions(-1, 32)).toThrow(/maxSessions: -1/);
  });

  it('caps effective min idle threshold when sessionIdleTimeoutMs is shorter than 60s', () => {
    expect(resolveEffectiveIdleEvictionMinIdleMs(30 * 60_000)).toBe(
      DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
    );
    expect(resolveEffectiveIdleEvictionMinIdleMs(0)).toBe(
      DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
    );
    expect(resolveEffectiveIdleEvictionMinIdleMs(15_000)).toBe(15_000);
  });

  it('selects the oldest eligible idle candidate by max(createdAt, sessionLastSeenAt, lastSubscriberLeftAt, lastTurnEndedAtMs)', () => {
    const base = 1_700_000_000_000;
    const now = base + 300_000;
    const candidates: IdleEvictionCandidateSnapshot[] = [
      {
        sessionId: 's-refreshed-heartbeat',
        createdAt: new Date(base).toISOString(),
        sessionLastSeenAt: base + 200_000,
      },
      {
        sessionId: 's-refreshed-sub',
        createdAt: new Date(base + 1_000).toISOString(),
        lastSubscriberLeftAt: base + 220_000,
      },
      {
        sessionId: 's-refreshed-turn',
        createdAt: new Date(base + 2_000).toISOString(),
        lastTurnEndedAtMs: base + 250_000, // only 50s idle < 60s
      },
      {
        sessionId: 's-oldest-idle',
        createdAt: new Date(base + 5_000).toISOString(),
        sessionLastSeenAt: base + 50_000,
      },
      {
        sessionId: 's-corrupt-created',
        createdAt: 'not-a-date',
      },
    ];

    expect(getIdleEvictionLastActiveAt(candidates[4]!)).toBeUndefined();

    const selected = selectOldestIdleEvictionCandidate(candidates, {
      now,
      minIdleMs: DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
      isEligible: () => true,
    });
    expect(selected?.sessionId).toBe('s-oldest-idle');

    // Excluding s-oldest-idle falls through to s-refreshed-heartbeat (200s < 220s).
    const next = selectOldestIdleEvictionCandidate(candidates, {
      now,
      minIdleMs: DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
      isEligible: () => true,
      attemptedIds: new Set(['s-oldest-idle']),
    });
    expect(next?.sessionId).toBe('s-refreshed-heartbeat');

    // Boundary: 59,999ms idle is protected, 60,000ms idle is eligible.
    expect(
      selectOldestIdleEvictionCandidate([candidates[2]!], {
        now: base + 250_000 + 59_999,
        minIdleMs: 60_000,
        isEligible: () => true,
      }),
    ).toBeUndefined();
    expect(
      selectOldestIdleEvictionCandidate([candidates[2]!], {
        now: base + 250_000 + 60_000,
        minIdleMs: 60_000,
        isEligible: () => true,
      })?.sessionId,
    ).toBe('s-refreshed-turn');
  });
});

describe('maxSessions LRU idle session eviction', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('evicts the least-recently-active zero-subscriber idle session before rejecting spawnOrAttach', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const handle = makeChannel({ sessionIdPrefix: 'sess' });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(10_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      // Refresh s1 with a heartbeat so s2 becomes the least-recently-active session.
      await vi.advanceTimersByTimeAsync(10_000);
      bridge.recordHeartbeat(s1.sessionId, { clientId: s1.clientId });

      // Advance past the 60s minimum idle grace for both sessions.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const s3 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(bridge.sessionCount).toBe(2);

      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toContain(s1.sessionId);
      expect(liveIds).toContain(s3.sessionId);
      expect(liveIds).not.toContain(s2.sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('respects lastSubscriberLeftAt after SSE disconnect for both grace protection and LRU ordering', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const handle = makeChannel({ sessionIdPrefix: 'sub' });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      // Subscribe to s1 and s2, wait 2 minutes, then disconnect s1 only.
      const sub1 = openSseSubscription(bridge, s1.sessionId);
      const sub2 = openSseSubscription(bridge, s2.sessionId);
      await vi.advanceTimersByTimeAsync(120_000);
      await sub1.close();

      // 10s after s1's SSE disconnected: s1 is still in grace window (< 60s),
      // and s2 still has an active subscriber -> must reject with 503.
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);

      // Disconnect s2 now, then advance 55s: s1 has been idle 65s (>= 60s)
      // while s2 has only been idle 55s (< 60s) -> s1 is evicted, s2 kept.
      await sub2.close();
      await vi.advanceTimersByTimeAsync(55_000);

      const s3 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([s2.sessionId, s3.sessionId]),
      );
      expect(liveIds).not.toContain(s1.sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('evicts idle sessions for loadSession and preserves transcript so evicted session can be loaded back', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const handle = makeChannel({ sessionIdPrefix: 'load' });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      // Keep s2 subscribed so s1 is deterministically chosen.
      const sub2 = openSseSubscription(bridge, s2.sessionId);

      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const loaded = await bridge.loadSession({
        sessionId: 'hist-1',
        workspaceCwd: WS_A,
      });
      expect(loaded.sessionId).toBe('hist-1');
      expect(bridge.sessionCount).toBe(2);

      // Evicted s1 was only closed in memory (transcript preserved on disk) ->
      // once hist-1 ages past idle grace, s1 can be loaded back cleanly.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const reloaded = await bridge.loadSession({
        sessionId: s1.sessionId,
        workspaceCwd: WS_A,
      });
      expect(reloaded.sessionId).toBe(s1.sessionId);
      expect(bridge.sessionCount).toBe(2);
      await sub2.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('never evicts sessions with active SSE subscriber, active prompt, or pending permission', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const promptGate = deferred<PromptResponse>();
    let permSessionId: string | undefined;
    const handle = makeChannel({
      sessionIdPrefix: 'busy',
      promptImpl: async (params) => {
        if (params.sessionId === permSessionId) {
          void handle.agentConnection.requestPermission({
            sessionId: params.sessionId,
            toolCall: {
              toolCallId: 'tc-1',
              title: 'Run shell',
              kind: 'execute',
              status: 'pending',
            },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          });
        }
        return promptGate.promise;
      },
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 3,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const sSub = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sPrompt = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sPerm = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      permSessionId = sPerm.sessionId;

      const sub = openSseSubscription(bridge, sSub.sessionId);
      const pPrompt = bridge.sendPrompt(sPrompt.sessionId, {
        sessionId: sPrompt.sessionId,
        prompt: [{ type: 'text', text: 'working' }],
      });
      const pPerm = bridge.sendPrompt(sPerm.sessionId, {
        sessionId: sPerm.sessionId,
        prompt: [{ type: 'text', text: 'needs permission' }],
      });
      await vi.waitFor(() => {
        expect(
          bridge.getSessionPendingPermissionIds(sPerm.sessionId).length,
        ).toBe(1);
      });

      // Even after 10 minutes, all 3 sessions are active/waiting -> must throw 503.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.sessionCount).toBe(3);

      await sub.close();
      promptGate.resolve({ stopReason: 'end_turn' });
      await Promise.allSettled([pPrompt, pPerm]);
    } finally {
      await bridge.shutdown();
    }
  });

  it('respects child active-work hold contract: skips held oldest session and evicts next eligible idle session, or throws 503 if all held', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const heldSessionIds = new Set<string>();
    const closeCalls: Array<{ sessionId: string; closeIfUnheld: unknown }> = [];
    const handle = makeChannel({
      sessionIdPrefix: 'child',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          const sid = String(params['sessionId']);
          const closeIfUnheld = params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM];
          closeCalls.push({ sessionId: sid, closeIfUnheld });
          if (closeIfUnheld === true && heldSessionIds.has(sid)) {
            return {
              closed: false,
              holds: [
                {
                  id: 'shell-1',
                  category: 'background_shell',
                },
              ],
            };
          }
          return { closed: true };
        }
        return {};
      },
    });

    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });

      // Mark oldest session s1 as holding a child background shell task.
      heldSessionIds.add(s1.sessionId);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // Bridge tries s1 first (child refuses), keeps s1 alive, and evicts s2 instead.
      const s3 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([s1.sessionId, s3.sessionId]),
      );
      expect(liveIds).not.toContain(s2.sessionId);
      expect(closeCalls[0]).toEqual({
        sessionId: s1.sessionId,
        closeIfUnheld: true,
      });
      expect(closeCalls[1]).toEqual({
        sessionId: s2.sessionId,
        closeIfUnheld: true,
      });

      // Now mark s3 as also held -> ALL sessions held -> must reject with 503.
      heldSessionIds.add(s3.sessionId);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.sessionCount).toBe(2);
    } finally {
      await bridge.shutdown();
    }
  });

  it('branchSession evicts another idle session when at cap, but never evicts its own source session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    let branchSeq = 0;
    const makeBranchChannel = () =>
      makeChannel({
        sessionIdPrefix: 'br',
        extMethodImpl: (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
            return {
              newSessionId: `branched-${++branchSeq}`,
              name: `Branch ${branchSeq}`,
            };
          }
          return {};
        },
      });

    // Case 1: maxSessions = 1 -> sole session is the source -> NEVER evicted.
    const h1 = makeBranchChannel();
    const b1 = makeBridge({
      channelFactory: async () => h1.channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const source = await b1.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      await expect(
        b1.branchSession(source.sessionId, {}),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(b1.sessionCount).toBe(1);
    } finally {
      await b1.shutdown();
    }

    // Case 2: maxSessions = 2 -> older idle sibling s1 evicted, source s2 kept.
    const h2 = makeBranchChannel();
    const b2 = makeBridge({
      channelFactory: async () => h2.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const s1 = await b2.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const source = await b2.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const branched = await b2.branchSession(source.sessionId, {});
      expect(branched.sessionId).toBe('branched-1');
      const liveIds = b2
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([source.sessionId, 'branched-1']),
      );
      expect(liveIds).not.toContain(s1.sessionId);
    } finally {
      await b2.shutdown();
    }
  });

  it('serializes concurrent spawnOrAttach bursts at maxSessions so live+in-flight slots never exceed the cap', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    let peakSessions = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'race',
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          await Promise.resolve();
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const sIdle = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const sActive = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sub = openSseSubscription(bridge, sActive.sessionId);

      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // Fire 4 concurrent spawns at maxSessions=2 when only 1 idle session exists.
      const results = await Promise.allSettled([
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ]);
      peakSessions = Math.max(peakSessions, bridge.sessionCount);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(3);
      for (const r of rejected) {
        expect((r as PromiseRejectedResult).reason).toBeInstanceOf(
          SessionLimitExceededError,
        );
      }
      expect(peakSessions).toBeLessThanOrEqual(2);
      expect(bridge.sessionCount).toBe(2);
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toContain(sActive.sessionId);
      expect(liveIds).not.toContain(sIdle.sessionId);
      await sub.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('coalesces concurrent loadSession calls for the same sessionId without evicting a second idle session', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const loadGate = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'coal',
      loadSessionImpl: async () => {
        await loadGate.promise;
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const p1 = bridge.loadSession({
        sessionId: 'target-same',
        workspaceCwd: WS_A,
      });
      const p2 = bridge.loadSession({
        sessionId: 'target-same',
        workspaceCwd: WS_A,
      });
      loadGate.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);

      expect(r1.sessionId).toBe('target-same');
      expect(r2.sessionId).toBe('target-same');
      expect(r2.attached).toBe(true);
      // Only s1 (oldest) was evicted; s2 survived because p2 coalesced onto p1!
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([s2.sessionId, 'target-same']),
      );
      expect(liveIds).not.toContain(s1.sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('releases capacity reservation cleanly when freshSessionAdmission rejects or close fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    let rejectTotal = true;
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({ sessionIdPrefix: `tot-${++channelSeq}` }).channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
      freshSessionAdmission: () => {
        if (rejectTotal) {
          throw new TotalSessionLimitExceededError(1);
        }
        return { release: () => {} };
      },
    });

    try {
      rejectTotal = false;
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // Eviction frees s1, then total-session admission rejects -> must NOT leak reservation.
      rejectTotal = true;
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(TotalSessionLimitExceededError);
      expect(bridge.sessionCount).toBe(0);

      // Subsequent spawn succeeds cleanly without deadlocking or hitting stale reservation.
      rejectTotal = false;
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(s2.sessionId).not.toBe(s1.sessionId);
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }

    // Separate check: if channel refuses close (fails to remove entry), throw 503.
    const failHandle = makeChannel({
      sessionIdPrefix: 'fail',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          throw RequestError.internalError({ message: 'close denied' });
        }
        return {};
      },
    });
    const failFactory: ChannelFactory = async () => failHandle.channel;
    const failBridge = makeBridge({
      channelFactory: failFactory,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      await failBridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      await expect(
        failBridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(failBridge.sessionCount).toBe(1);
    } finally {
      await failBridge.shutdown();
    }
  });

  it('evicts idle sessions for resumeSession and coalesces concurrent single-scope spawns without double eviction', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const spawnGate = deferred<void>();
    let gateNextSpawn = false;
    let idSeq = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'res',
      newSessionImpl: async () => {
        if (gateNextSpawn) {
          await spawnGate.promise;
        }
        return { sessionId: `res-sess-${++idSeq}` };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'single',
      sessionReapIntervalMs: 0,
    });

    try {
      // Seed 2 thread-scoped sessions so defaultEntry is unset while at maxSessions=2.
      const s1 = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionScope: 'thread',
      });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // Two concurrent single-scope spawns at cap: only s1 is evicted; p2 coalesces onto p1.
      gateNextSpawn = true;
      const p1 = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const p2 = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      spawnGate.resolve();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.sessionId).toBe(r2.sessionId);
      expect(r2.attached).toBe(true);
      expect(bridge.sessionCount).toBe(2);
      const idsAfterSingle = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(idsAfterSingle).toEqual(
        expect.arrayContaining([s2.sessionId, r1.sessionId]),
      );
      expect(idsAfterSingle).not.toContain(s1.sessionId);

      // resumeSession also evicts the oldest idle session (s2) at cap.
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const resumed = await bridge.resumeSession({
        sessionId: 'resumed-1',
        workspaceCwd: WS_A,
      });
      expect(resumed.sessionId).toBe('resumed-1');
      expect(bridge.sessionCount).toBe(2);
      const idsAfterResume = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(idsAfterResume).toContain('resumed-1');
      expect(idsAfterResume).not.toContain(s2.sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects cleanly when bridge.shutdown() races with an in-flight capacity eviction', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const closeStarted = deferred<void>();
    const closeFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'shut',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeStarted.resolve();
          await closeFinish.promise;
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    await bridge.spawnOrAttach({ workspaceCwd: WS_A });
    await vi.advanceTimersByTimeAsync(
      DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
    );

    const pendingSpawnResult = bridge
      .spawnOrAttach({ workspaceCwd: WS_A })
      .then(
        () => undefined,
        (err: unknown) => err,
      );
    await closeStarted.promise;
    const shutdownPromise = bridge.shutdown();
    closeFinish.resolve();
    await vi.advanceTimersByTimeAsync(ACTIVE_WORK_CLOSE_TIMEOUT_MS + 1_000);

    const spawnError = await pendingSpawnResult;
    expect(spawnError).toBeInstanceOf(Error);
    expect((spawnError as Error).message).toMatch(/shutting down/i);
    await shutdownPromise;
  });

  it('bypasses eviction when a queued loadSession collides with a concurrent spawnOrAttach reserving the same sessionId', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const spawnGate = deferred<void>();
    let gateRequestedSpawn = false;
    let resvSeq = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'resv',
      newSessionImpl: async () => {
        if (gateRequestedSpawn) {
          await spawnGate.promise;
          return { sessionId: 'requested-same-id' };
        }
        return { sessionId: `resv-sess-${++resvSeq}` };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const s2 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      gateRequestedSpawn = true;
      const pSpawn = bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: 'requested-same-id',
      });
      const pLoad = bridge
        .loadSession({
          workspaceCwd: WS_A,
          sessionId: 'requested-same-id',
        })
        .then(
          () => undefined,
          (err: unknown) => err,
        );

      const loadError = await pLoad;
      expect(loadError).toBeInstanceOf(RestoreInProgressError);

      spawnGate.resolve();
      const spawned = await pSpawn;
      expect(spawned.sessionId).toBe('requested-same-id');

      // Only s1 (oldest) was evicted for pSpawn; s2 survived because pLoad bypassed!
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([s2.sessionId, 'requested-same-id']),
      );
      expect(liveIds).not.toContain(s1.sessionId);
    } finally {
      await bridge.shutdown();
    }
  });

  it('holds the branchSession capacity reservation across async sessionBranch extMethod so concurrent spawns cannot exceed maxSessions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'brhold',
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'branched-reserved', name: 'Reserved' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });

    try {
      const sIdle = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(5_000);
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const subSource = openSseSubscription(bridge, source.sessionId);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      // branchSession evicts sIdle, holds pendingReservations=1, and pauses inside extMethod.
      const pBranch = bridge.branchSession(source.sessionId, {});
      await branchStarted.promise;
      expect(bridge.sessionCount).toBe(1);

      // While extMethod is in flight, a concurrent spawn MUST see the reserved slot
      // and reject with SessionLimitExceededError instead of stealing it and exceeding maxSessions=2.
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);

      branchFinish.resolve();
      const branched = await pBranch;
      expect(branched.sessionId).toBe('branched-reserved');
      expect(bridge.sessionCount).toBe(2);
      const liveIds = bridge
        .getDaemonStatusSnapshot()
        .sessions.map((s) => s.sessionId);
      expect(liveIds).toEqual(
        expect.arrayContaining([source.sessionId, 'branched-reserved']),
      );
      expect(liveIds).not.toContain(sIdle.sessionId);
      await subSource.close();
    } finally {
      await bridge.shutdown();
    }
  });
});
