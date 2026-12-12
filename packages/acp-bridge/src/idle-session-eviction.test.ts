/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { PROTOCOL_VERSION, RequestError } from '@agentclientprotocol/sdk';
import type {
  InitializeResponse,
  PromptResponse,
} from '@agentclientprotocol/sdk';
import {
  BridgeChannelQuarantinedError,
  RestoreInProgressError,
  SessionLimitExceededError,
  SessionNotFoundError,
  TotalSessionLimitExceededError,
} from './bridgeErrors.js';
import { SessionArtifactStore } from './sessionArtifacts.js';
import { SessionAttachmentStore } from './sessionAttachments.js';
import { SERVE_CONTROL_EXT_METHODS } from './status.js';
import type { ChannelFactory } from './channel.js';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_CLOSE_TIMEOUT_MS,
  ACTIVE_WORK_HEARTBEAT_INTERVAL_MS,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  ACTIVE_WORK_NOTIFICATION_METHOD,
  DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY,
  type AcpSessionBridge,
} from './bridgeTypes.js';
import {
  createCapacityEvictionController,
  createIdleSessionReaper,
  DEFAULT_IDLE_EVICTION_MIN_IDLE_MS,
  getIdleEvictionLastActiveAt,
  hasInFlightPromptActivity,
  hasLocalIdleEvictionBlocker,
  parseMaxSessions,
  resolveEffectiveIdleEvictionMinIdleMs,
  selectOldestIdleEvictionCandidate,
  type CapacityEvictionController,
  type IdleEvictionCandidateSnapshot,
  type IdleEvictionLocalState,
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

async function sendActiveWorkSnapshot(
  handle: ReturnType<typeof makeChannel>,
  seq: number,
  sessions: Array<{
    sessionId: string;
    holds: Array<{ id: string; category: string }>;
    hasRunningBackgroundTasks?: boolean;
  }>,
): Promise<void> {
  await handle.agentConnection.extNotification(
    ACTIVE_WORK_NOTIFICATION_METHOD,
    {
      v: ACTIVE_WORK_HEARTBEAT_VERSION,
      seq,
      sessions,
    },
  );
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
    // A fractional cap would silently admit ceil(cap) sessions, drifting from
    // the settings entry point, which already requires an integer.
    expect(() => parseMaxSessions(2.5, 32)).toThrow(/maxSessions: 2\.5/);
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
  it('tracks attachment time separately from a heartbeat observation', () => {
    const createdAt = Date.parse('2026-01-01T00:00:00.000Z');
    const attachedAt = createdAt + 120_000;
    expect(
      getIdleEvictionLastActiveAt({
        sessionId: 'warm-reattached',
        createdAt: new Date(createdAt).toISOString(),
        lastClientAttachedAt: attachedAt,
      }),
    ).toBe(attachedAt);
  });

  it('reaper shares the selector activity definition and never reaps an unparseable createdAt', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const now = Date.now();
    const reaped: string[] = [];
    const entries = new Map<string, IdleEvictionCandidateSnapshot>([
      // Unparseable createdAt and no heartbeat: NaN idle must not bypass the
      // threshold guard.
      ['bad-created', { sessionId: 'bad-created', createdAt: 'not-a-date' }],
      // Stale heartbeat but a recent turn: the selector counts the turn, so
      // the TTL path must not reap it either.
      [
        'recent-turn',
        {
          sessionId: 'recent-turn',
          createdAt: new Date(now - 600_000).toISOString(),
          sessionLastSeenAt: now - 600_000,
          lastTurnEndedAtMs: now - 1_000,
        },
      ],
      [
        'genuinely-idle',
        {
          sessionId: 'genuinely-idle',
          createdAt: new Date(now - 600_000).toISOString(),
        },
      ],
    ]);
    const reaper = createIdleSessionReaper({
      sessionReapIntervalMs: 1_000,
      sessionIdleTimeoutMs: 60_000,
      isStopped: () => false,
      getEntries: () => entries,
      isAutoCloseCandidate: () => true,
      onReap: (entry) => {
        reaped.push(entry.sessionId);
        entries.delete(entry.sessionId);
      },
      writeLog: () => {},
    });
    reaper.start();
    vi.advanceTimersByTime(5_000);
    reaper.stop();
    expect(reaped).toEqual(['genuinely-idle']);
  });

  it('treats each in-flight prompt activity clause as active on its own', () => {
    const quiet = {
      promptActive: false,
      goalTurnActive: false,
      backgroundTurn: undefined,
      deferredRestoreAskUserQuestionPrompts: new Map<string, string>(),
    };
    expect(hasInFlightPromptActivity(quiet)).toBe(false);
    expect(hasInFlightPromptActivity({ ...quiet, promptActive: true })).toBe(
      true,
    );
    expect(hasInFlightPromptActivity({ ...quiet, goalTurnActive: true })).toBe(
      true,
    );
    expect(hasInFlightPromptActivity({ ...quiet, backgroundTurn: {} })).toBe(
      true,
    );
    expect(
      hasInFlightPromptActivity({
        ...quiet,
        deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
      }),
    ).toBe(true);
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
                  category: 'shell',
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

      // Inside the heartbeat freshness window the adopted hold makes s1
      // ineligible, so a second admission must not re-probe it. A category the
      // bridge does not recognize is dropped, leaving the refusal keyed only
      // off `closed: false` and s1 open to another probe.
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(
        closeCalls.filter((call) => call.sessionId === s1.sessionId),
      ).toHaveLength(1);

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
          peakSessions = Math.max(peakSessions, bridge.sessionCount);
          await Promise.resolve();
          peakSessions = Math.max(peakSessions, bridge.sessionCount);
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => {
        peakSessions = Math.max(peakSessions, bridge.sessionCount);
        return handle.channel;
      },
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

      // Total-session admission rejects BEFORE destructive eviction -> s1 survives
      // and no reservation is leaked.
      rejectTotal = true;
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(TotalSessionLimitExceededError);
      expect(bridge.sessionCount).toBe(1);
      expect(() => bridge.getSessionSummary(s1.sessionId)).not.toThrow();

      // Subsequent spawn succeeds cleanly by evicting the surviving idle s1.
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

  it('preserves a branch session source during detached-retained capacity reclamation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const handle = makeChannel({
      sessionIdPrefix: 'branch-retained',
      extMethodImpl: (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          return { newSessionId: 'detached-branch-child', name: 'Child' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(source.sessionId, {
        sessionId: source.sessionId,
        prompt: [{ type: 'text', text: 'settle parent turn' }],
      });
      await bridge.detachClient(source.sessionId, source.clientId);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const branch = await bridge.branchSession(source.sessionId, {});
      expect(branch.sessionId).toBe('detached-branch-child');
      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
      expect(() => bridge.getSessionSummary(sibling.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('allows one idle-eviction admission at time while slot sync reservations are locked out', async () => {
    let slots = 1;
    let closes = 0;
    const closeStarted = deferred<void>();
    const controller: CapacityEvictionController =
      createCapacityEvictionController({
        maxSessions: 1,
        getUsedSlots: () => slots + controller.reservedSlots,
        getCandidates: () => [
          { sessionId: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
        ],
        isEligible: () => true,
        evictCandidate: async () => {
          closes++;
          slots = 0;
          closeStarted.resolve();
          return true;
        },
        minIdleMs: 0,
      });

    const admission = controller.acquireSlotWithEviction({
      holdMutexUntilRelease: true,
    });
    await closeStarted.promise;

    // The eviction has yielded a free slot but has not yet been reserved for
    // its owner; a concurrent synchronous admission must not steal it.
    expect(controller.tryReserveSlotSync()).toBeNull();
    const acquired = await admission;
    expect(acquired.bypassed).toBe(false);
    expect(controller.reservedSlots).toBe(1);
    expect(closes).toBe(1);

    acquired.release();
    const later = controller.tryReserveSlotSync();
    expect(later).not.toBeNull();
    later?.();
  });

  it('rejects without evicting any candidate when a single eviction cannot bring usedSlots below maxSessions', async () => {
    const evictCandidate = vi.fn(async () => true);
    const controller: CapacityEvictionController =
      createCapacityEvictionController({
        maxSessions: 2,
        getUsedSlots: () => 3,
        getCandidates: () => [
          { sessionId: 'old', createdAt: '2026-01-01T00:00:00.000Z' },
        ],
        isEligible: () => true,
        evictCandidate,
        minIdleMs: 0,
      });

    await expect(
      controller.acquireSlotWithEviction({ holdMutexUntilRelease: true }),
    ).rejects.toBeInstanceOf(SessionLimitExceededError);
    expect(evictCandidate).not.toHaveBeenCalled();
  });

  it('does not double-count a restoring session already registered in byId during its restore tail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const runScenario = async (maxSessions: 2 | 3) => {
      const restoreEntered = deferred<void>();
      const restoreFinish = deferred<void>();
      const restoreSpy = vi
        .spyOn(SessionArtifactStore.prototype, 'restore')
        .mockImplementationOnce(async () => {
          restoreEntered.resolve();
          await restoreFinish.promise;
          return [];
        });
      const handle = makeChannel({
        sessionIdPrefix: `tail-${maxSessions}`,
        initializeImpl: () => ({
          protocolVersion: PROTOCOL_VERSION,
          agentCapabilities: { loadSession: true },
        }),
        loadSessionImpl: async () => ({}),
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxSessions,
        sessionScope: 'thread',
        sessionReapIntervalMs: 0,
      });
      try {
        const idleB = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await vi.advanceTimersByTimeAsync(
          DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
        );

        const restoringA = bridge.loadSession({
          workspaceCwd: WS_A,
          sessionId: `hist-A-${maxSessions}`,
        });
        await restoreEntered.promise;

        const admittedC = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        restoreFinish.resolve();
        await restoringA;

        if (maxSessions === 3) {
          // Only 2 real sessions (A + B) existed under cap 3, so B must stay alive.
          expect(bridge.sessionCount).toBe(3);
          expect(() => bridge.getSessionSummary(idleB.sessionId)).not.toThrow();
        } else {
          // Exactly 2 real sessions (A + B) existed under cap 2, so C evicts B and succeeds.
          expect(bridge.sessionCount).toBe(2);
          expect(() => bridge.getSessionSummary(idleB.sessionId)).toThrow();
        }
        expect(() =>
          bridge.getSessionSummary(`hist-A-${maxSessions}`),
        ).not.toThrow();
        expect(() =>
          bridge.getSessionSummary(admittedC.sessionId),
        ).not.toThrow();
      } finally {
        restoreSpy.mockRestore();
        await bridge.shutdown();
      }
    };

    await runScenario(3);
    await runScenario(2);
  });

  it('never evicts a session whose child reports running background tasks even with zero client holds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const handle = makeChannel({
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true, holds: [] }
          : {},
    });
    let spawnSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        if (++spawnSeq === 1) return handle.channel;
        return makeChannel({
          sessionIdPrefix: `background-idle-${spawnSeq}`,
          initializeImpl: () => activeWorkInitializeResponse(),
          extMethodImpl: (method) =>
            method === SERVE_CONTROL_EXT_METHODS.sessionClose
              ? { closed: true, holds: [] }
              : {},
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      await sendActiveWorkSnapshot(handle, 1, [
        {
          sessionId: session.sessionId,
          holds: [],
          hasRunningBackgroundTasks: true,
        },
      ]);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.getSessionSummary(session.sessionId)).toBeDefined();

      // Once the same child reports it is truly idle, the normal LRU path
      // still reclaims that session instead of leaving it permanently pinned.
      await sendActiveWorkSnapshot(handle, 2, [
        {
          sessionId: session.sessionId,
          holds: [],
          hasRunningBackgroundTasks: false,
        },
      ]);
      const next = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(next.sessionId).not.toBe(session.sessionId);
      expect(() => bridge.getSessionSummary(session.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('releases a restore capacity reservation when fresh-session admission fails after eviction', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    let rejectAdmission = false;
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({ sessionIdPrefix: `restore-fail-${++channelSeq}` })
          .channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
      freshSessionAdmission: () => {
        if (rejectAdmission) throw new TotalSessionLimitExceededError(1);
        return { release: () => {} };
      },
    });
    try {
      const s1 = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      rejectAdmission = true;
      await expect(
        bridge.loadSession({ workspaceCwd: WS_A, sessionId: 'restore-fails' }),
      ).rejects.toBeInstanceOf(TotalSessionLimitExceededError);
      expect(bridge.sessionCount).toBe(1);
      expect(() => bridge.getSessionSummary(s1.sessionId)).not.toThrow();

      rejectAdmission = false;
      const next = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(next.sessionId).not.toBe('restore-fails');
      expect(next.sessionId).not.toBe(s1.sessionId);
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('honors an explicit sessionIdleTimeoutMs shorter than the default min-idle eviction grace', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        makeChannel({ sessionIdPrefix: `short-idle-${++channelSeq}` }).channel,
      maxSessions: 1,
      sessionIdleTimeoutMs: 15_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const old = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(20_000);
      const next = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(next.sessionId).not.toBe(old.sessionId);
      expect(bridge.sessionCount).toBe(1);
      expect(() => bridge.getSessionSummary(old.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('protects a fork source without SSE for the whole async branch operation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'fork-live',
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'branch-live-child' };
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
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const branchPromise = bridge.branchSession(source.sessionId, {});
      await branchStarted.promise;
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
      expect(() => bridge.getSessionSummary(sibling.sessionId)).toThrow();

      branchFinish.resolve();
      const branch = await branchPromise;
      expect(branch.sessionId).toBe('branch-live-child');
      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('reclaims an older non-source detached session before rejecting a branch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const handle = makeChannel({
      sessionIdPrefix: 'detached-other',
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionBranch
          ? { newSessionId: 'detached-other-child' }
          : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const detached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(detached.sessionId, detached.clientId);
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const branch = await bridge.branchSession(source.sessionId, {});
      expect(branch.sessionId).toBe('detached-other-child');
      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
      expect(() => bridge.getSessionSummary(detached.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('refreshes LRU eligibility after a successful warm reattach', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const first = makeChannel({ sessionIdPrefix: 'warm-original' });
    const second = makeChannel({ sessionIdPrefix: 'warm-watched' });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        channelSeq++ === 0 ? first.channel : second.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionReapIntervalMs: 0,
    });
    try {
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(source.sessionId, source.clientId);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      const watched = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const subscription = openSseSubscription(bridge, watched.sessionId);

      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      const reattached = await bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: source.sessionId,
      });
      expect(reattached.attached).toBe(true);
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
      await subscription.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('preserves daemon standalone provenance across a queued restore bypass', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const loadGate = deferred<void>();
    const handle = makeChannel({
      loadSessionImpl: async () => {
        await loadGate.promise;
        return {};
      },
    });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        channelSeq++;
        if (channelSeq === 1) return handle.channel;
        return makeChannel({
          loadSessionImpl: async () => {
            await loadGate.promise;
            return {};
          },
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const loading = bridge.loadSession({
        workspaceCwd: WS_A,
        sessionId: 'standalone-conflict',
      });
      const standaloneError = bridge
        .spawnStandaloneSession({
          workspaceCwd: WS_A,
          sessionId: 'standalone-conflict',
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      loadGate.resolve();
      await loading;
      const error = (await standaloneError) as Error & { cause?: unknown };
      expect(error?.cause).toBeInstanceOf(RestoreInProgressError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('allows a subscribe during a conditional-close probe and refuses it once teardown begins', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const closeStarted = deferred<void>();
    const closeFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'closing-subscriber',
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
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        channelSeq++;
        if (channelSeq === 1) return handle.channel;
        return makeChannel({
          initializeImpl: () => activeWorkInitializeResponse(),
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const old = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const spawning = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await closeStarted.promise;
      // The child has not answered yet, so the session may still survive the
      // probe: a reconnecting client must not be handed a terminal 404.
      const duringProbe = openSseSubscription(bridge, old.sessionId);
      closeFinish.resolve();
      await spawning;
      await duringProbe.close();
      expect(() => bridge.subscribeEvents(old.sessionId)).toThrow(
        SessionNotFoundError,
      );
    } finally {
      closeFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('keeps a session subscribable after the child refuses the conditional close', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const closeStarted = deferred<void>();
    const closeFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'refused-subscriber',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeStarted.resolve();
          await closeFinish.promise;
          return {
            closed: false,
            holds: [{ id: 'shell-1', category: 'shell' }],
          };
        }
        return {};
      },
    });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () => {
        channelSeq++;
        if (channelSeq === 1) return handle.channel;
        return makeChannel({
          initializeImpl: () => activeWorkInitializeResponse(),
        }).channel;
      },
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const old = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      const spawning = bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const spawnResult = spawning.then(
        () => undefined,
        (error: unknown) => error,
      );
      await closeStarted.promise;
      const duringProbe = openSseSubscription(bridge, old.sessionId);
      closeFinish.resolve();
      expect(await spawnResult).toBeInstanceOf(SessionLimitExceededError);
      expect(bridge.sessionCount).toBe(1);
      expect(() => bridge.getSessionSummary(old.sessionId)).not.toThrow();
      const afterRefusal = openSseSubscription(bridge, old.sessionId);
      await afterRefusal.close();
      await duringProbe.close();
    } finally {
      closeFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('releases the branch source capacity hold after admission fails', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const first = makeChannel({ sessionIdPrefix: 'failed-branch' });
    let channelSeq = 0;
    const bridge = makeBridge({
      channelFactory: async () =>
        channelSeq++ === 0
          ? first.channel
          : makeChannel({ sessionIdPrefix: `failed-branch-${channelSeq}` })
              .channel,
      maxSessions: 1,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      await expect(
        bridge.branchSession(source.sessionId, { persistOnly: true }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);

      const replacement = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(replacement.sessionId).not.toBe(source.sessionId);
      expect(() => bridge.getSessionSummary(source.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });

  it('accounts for another branch reservation before stopping detached reclaim', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'reserved-detached',
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'third-child' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 3,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const detached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(detached.sessionId, detached.clientId);
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const branchPromise = bridge.branchSession(source.sessionId, {});
      await branchStarted.promise;
      const next = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(() => bridge.getSessionSummary(detached.sessionId)).toThrow();
      expect(() => bridge.getSessionSummary(next.sessionId)).not.toThrow();
      expect(bridge.sessionCount).toBe(2);
      branchFinish.resolve();
      const branch = await branchPromise;
      expect(branch.sessionId).toBe('third-child');
      expect(bridge.sessionCount).toBe(3);
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not hold a counted capacity slot across a persistOnly branch fork', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      sessionIdPrefix: 'persist-only',
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'persisted-fork' };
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
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const branchPromise = bridge.branchSession(source.sessionId, {
        persistOnly: true,
      });
      await branchStarted.promise;

      const concurrent = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      expect(concurrent.sessionId).not.toBe(source.sessionId);
      expect(bridge.sessionCount).toBe(2);

      branchFinish.resolve();
      const branch = await branchPromise;
      expect(branch.sessionId).toBe('persisted-fork');
      expect(bridge.sessionCount).toBe(2);
    } finally {
      await bridge.shutdown();
    }
  });

  it('allows a session with settled persisted attachments to be reaped at idle TTL while preserving retirement holds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const attachmentsRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-idle-attachments-'),
    );
    const handle = makeChannel({
      sessionIdPrefix: 'settled-att',
      initializeImpl: () => activeWorkInitializeResponse(),
      extMethodImpl: (method) =>
        method === SERVE_CONTROL_EXT_METHODS.sessionClose
          ? { closed: true, holds: [] }
          : {},
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionAttachmentsRoot: attachmentsRoot,
      maxSessions: 2,
      sessionIdleTimeoutMs: 60_000,
      sessionReapIntervalMs: 10_000,
      sessionScope: 'thread',
    });
    try {
      const directStore = new SessionAttachmentStore(
        attachmentsRoot,
        'direct-settled-session',
      );
      await directStore.putAttachment(
        new Uint8Array([1, 2, 3]),
        'text/plain',
        'note.txt',
      );
      expect(directStore.hasRetirementHold()).toBe(true);
      expect(directStore.hasInFlightWork()).toBe(false);
      expect(
        hasLocalIdleEvictionBlocker(
          {
            sessionId: 'direct-settled-session',
            promptActive: false,
            pendingPermissionIds: new Set(),
            pendingInteractions: new Set(),
            midTurnMessageQueue: [],
            attachments: directStore,
          },
          new Map(),
        ),
      ).toBe(false);
      await directStore.close();

      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.storeSessionAttachment(
        session.sessionId,
        new Uint8Array([4, 5, 6]),
        'text/plain',
        { clientId: session.clientId },
        'screenshot.txt',
      );
      await vi.advanceTimersByTimeAsync(75_000);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      fs.rmSync(attachmentsRoot, { recursive: true, force: true });
    }
  });

  it('re-checks fresh-session admission after an in-flight branch mutation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const abandoned = deferred<void>();
    const handle = makeChannel({
      loadSessionImpl: (params) =>
        params.sessionId === 'abandoned-before-fork'
          ? abandoned.promise.then(() => ({}))
          : {},
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'branch-after-quarantine' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionScope: 'thread',
      sessionRestoreTimeoutMs: 20,
      maxSessions: 5,
      sessionReapIntervalMs: 0,
    });
    try {
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge.loadSession({
        sessionId: 'abandoned-before-fork',
        workspaceCwd: WS_A,
      });
      const timedOutResult = timedOut.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(20);

      const branch = bridge.branchSession(
        bridge.getDaemonStatusSnapshot().sessions[0]!.sessionId,
        {},
      );
      const branchResult = branch.then(
        () => undefined,
        (error: unknown) => error,
      );
      await branchStarted.promise;
      await vi.advanceTimersByTimeAsync(20);
      branchFinish.resolve();

      const branchError = await branchResult;
      expect(branchError).toBeInstanceOf(BridgeChannelQuarantinedError);
      expect(branchError).toMatchObject({
        reason: 'restore_settlement_overdue',
      });
      expect(() =>
        bridge.getSessionSummary('branch-after-quarantine'),
      ).toThrow();
      await timedOutResult;
    } finally {
      branchFinish.resolve();
      abandoned.reject(new Error('test cleanup'));
      await bridge.shutdown();
    }
  });

  it('protects a dispatched legacy branch source from detached-retention reclaim', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'detached-dispatch-child' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(source.sessionId, {
        sessionId: source.sessionId,
        prompt: [{ type: 'text', text: 'settle before detaching' }],
      });
      await bridge.detachClient(source.sessionId, source.clientId);
      await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      const branch = bridge.branchSession(source.sessionId, {});
      const branchResult = branch.then(
        () => undefined,
        (error: unknown) => error,
      );
      await branchStarted.promise;
      const contenderError = await bridge
        .spawnOrAttach({ workspaceCwd: WS_A })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      const sourceSurvived = () => {
        try {
          bridge.getSessionSummary(source.sessionId);
          return true;
        } catch {
          return false;
        }
      };
      expect(contenderError).toBeInstanceOf(SessionLimitExceededError);
      expect(sourceSurvived()).toBe(true);

      branchFinish.resolve();
      expect(await branchResult).toBeUndefined();
    } finally {
      branchFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('protects a dispatched legacy branch source from the idle reaper', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const handle = makeChannel({
      extMethodImpl: async (method) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          branchStarted.resolve();
          await branchFinish.promise;
          return { newSessionId: 'reaper-dispatch-child' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 3,
      sessionIdleTimeoutMs: 1_000,
      sessionReapIntervalMs: 1_000,
      sessionScope: 'thread',
    });
    try {
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sibling = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const subscription = openSseSubscription(bridge, sibling.sessionId);
      const branch = bridge.branchSession(source.sessionId, {});
      const branchResult = branch.then(
        () => undefined,
        (error: unknown) => error,
      );
      await branchStarted.promise;
      await vi.advanceTimersByTimeAsync(3_000);

      expect(() => bridge.getSessionSummary(source.sessionId)).not.toThrow();
      branchFinish.resolve();
      expect(await branchResult).toBeUndefined();
      await subscription.close();
    } finally {
      branchFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('does not evict a real parked deferred restore question at maxSessions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const handle = makeChannel({
      loadSessionImpl: () => ({
        configOptions: [],
        _meta: { [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true },
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 1,
      restoreAskUserQuestion: true,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const restored = await bridge.loadSession({
        sessionId: 'parked-question-under-cap-pressure',
        workspaceCwd: WS_A,
        clientId: 'restore-client',
        deferRestoreAskUserQuestionPrompt: true,
      });
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );

      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
      expect(
        bridge.fireDeferredRestoreAskUserQuestionPrompt?.(
          restored.sessionId,
          restored.clientId,
        ),
      ).toBe(true);
      await vi.waitFor(() => {
        expect(handle.agent.promptCalls).toHaveLength(1);
      });
    } finally {
      await bridge.shutdown();
    }
  });

  it('reaps a parked deferred restore question once the idle TTL expires with no cap pressure', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const handle = makeChannel({
      loadSessionImpl: () => ({
        configOptions: [],
        _meta: { [DAEMON_RESTORE_ASK_USER_QUESTION_META_KEY]: true },
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 4,
      restoreAskUserQuestion: true,
      sessionIdleTimeoutMs: 1_000,
      sessionReapIntervalMs: 1_000,
      sessionScope: 'thread',
    });
    try {
      await bridge.loadSession({
        sessionId: 'parked-question-crashed-client',
        workspaceCwd: WS_A,
        clientId: 'restore-client',
        deferRestoreAskUserQuestionPrompt: true,
      });
      expect(bridge.sessionCount).toBe(1);

      // The client died without detaching: nothing ever fires or discards the
      // parked question, so the TTL reaper is the only path that can free the
      // slot. Capacity eviction still refuses to touch it (pinned above).
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects a total-session admission before reclaiming a detached-retained survivor', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    let rejectAdmission = false;
    let channelSeq = 0;
    const closeCalls: string[] = [];
    const bridge = makeBridge({
      channelFactory: async () => {
        const handle = makeChannel({
          sessionIdPrefix: `detached-reject-${++channelSeq}`,
          extMethodImpl: (method, params) => {
            if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
              closeCalls.push(String(params['sessionId']));
              return { closed: true };
            }
            return {};
          },
        });
        return handle.channel;
      },
      maxSessions: 2,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
      freshSessionAdmission: () => {
        if (rejectAdmission) throw new TotalSessionLimitExceededError(2);
        return { release: () => {} };
      },
    });
    try {
      const retained = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(retained.sessionId, {
        sessionId: retained.sessionId,
        prompt: [{ type: 'text', text: 'settle then detach' }],
      });
      await bridge.detachClient(retained.sessionId, retained.clientId);
      const attached = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sub = openSseSubscription(bridge, attached.sessionId);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      expect(bridge.sessionCount).toBe(2);

      rejectAdmission = true;
      closeCalls.length = 0;
      await expect(
        bridge.spawnOrAttach({ workspaceCwd: WS_A }),
      ).rejects.toBeInstanceOf(TotalSessionLimitExceededError);

      // The rejection must not have destroyed the detached-retained session:
      // admission runs before any destructive reclaim.
      expect(closeCalls).toEqual([]);
      expect(bridge.sessionCount).toBe(2);
      expect(() => bridge.getSessionSummary(retained.sessionId)).not.toThrow();
      await sub.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('rejects a restoring branch admission before evicting its idle sibling', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    let rejectAdmission = false;
    const closeCalls: string[] = [];
    const handle = makeChannel({
      sessionIdPrefix: 'branch-admission',
      extMethodImpl: (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(String(params['sessionId']));
          return { closed: true };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          return { newSessionId: 'branch-child', name: 'Child' };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 2,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
      freshSessionAdmission: () => {
        if (rejectAdmission) throw new TotalSessionLimitExceededError(2);
        return { release: () => {} };
      },
    });
    try {
      const idle = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const sub = openSseSubscription(bridge, source.sessionId);
      await vi.advanceTimersByTimeAsync(
        DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
      );
      expect(bridge.sessionCount).toBe(2);

      rejectAdmission = true;
      closeCalls.length = 0;
      await expect(
        bridge.branchSession(source.sessionId, {}),
      ).rejects.toBeInstanceOf(TotalSessionLimitExceededError);

      // The restoring branch reserves admission through `beforeEvict`; without
      // it the LRU loop would destroy the idle sibling before the rejection.
      expect(closeCalls).toEqual([]);
      expect(bridge.sessionCount).toBe(2);
      expect(() => bridge.getSessionSummary(idle.sessionId)).not.toThrow();
      await sub.close();
    } finally {
      await bridge.shutdown();
    }
  });

  it('does not reclaim a detached-retained session for a persistOnly branch because of an unrelated reservation', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));
    const branchStarted = deferred<void>();
    const branchFinish = deferred<void>();
    const closeCalls: string[] = [];
    let branchCalls = 0;
    const handle = makeChannel({
      sessionIdPrefix: 'persist-only-probe',
      extMethodImpl: async (method, params) => {
        if (method === SERVE_CONTROL_EXT_METHODS.sessionBranch) {
          if (++branchCalls === 1) {
            branchStarted.resolve();
            await branchFinish.promise;
          }
          return { newSessionId: 'persist-only-child', name: 'Child' };
        }
        if (method === SERVE_CONTROL_EXT_METHODS.sessionClose) {
          closeCalls.push(String(params['sessionId']));
          return { closed: true };
        }
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 4,
      sessionPromptSettledCloseGraceMs: 300_000,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const pausedSource = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const source = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const retained = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(retained.sessionId, {
        sessionId: retained.sessionId,
        prompt: [{ type: 'text', text: 'settle then detach' }],
      });
      await bridge.detachClient(retained.sessionId, retained.clientId);
      await vi.advanceTimersByTimeAsync(DEFAULT_IDLE_EVICTION_MIN_IDLE_MS);
      expect(bridge.sessionCount).toBe(3);

      // A concurrent restoring branch holds one counted reservation while it
      // pauses inside sessionBranch. Three live sessions plus that reservation
      // must not make the persistOnly probe destroy the detached survivor.
      const pausedBranch = bridge.branchSession(pausedSource.sessionId, {});
      const pausedResult = pausedBranch.then(
        () => undefined,
        (error: unknown) => error,
      );
      await branchStarted.promise;

      closeCalls.length = 0;
      await bridge.branchSession(source.sessionId, { persistOnly: true });
      expect(closeCalls).toEqual([]);
      expect(bridge.sessionCount).toBe(3);
      expect(() => bridge.getSessionSummary(retained.sessionId)).not.toThrow();

      branchFinish.resolve();
      expect(await pausedResult).toBeUndefined();
    } finally {
      branchFinish.resolve();
      await bridge.shutdown();
    }
  });

  it('does not double-count a spawned session already registered in byId during its spawn tail', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T00:00:00.000Z'));

    const runScenario = async (maxSessions: 2 | 3) => {
      const parentEntered = deferred<void>();
      const parentFinish = deferred<void>();
      const handle = makeChannel({
        sessionIdPrefix: `spawn-tail-${maxSessions}`,
        extMethodImpl: async (method) => {
          if (method === SERVE_CONTROL_EXT_METHODS.sessionParent) {
            parentEntered.resolve();
            await parentFinish.promise;
            return { persisted: true };
          }
          return {};
        },
      });
      const bridge = makeBridge({
        channelFactory: async () => handle.channel,
        maxSessions,
        sessionScope: 'thread',
        sessionReapIntervalMs: 0,
      });
      try {
        const idleB = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        await vi.advanceTimersByTimeAsync(
          DEFAULT_IDLE_EVICTION_MIN_IDLE_MS + 1_000,
        );

        // A is registered in byId but its spawn promise is still pending on the
        // post-registration parent-lineage write.
        const spawningA = bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          parentSessionId: 'lineage-parent',
        });
        await parentEntered.promise;

        const admittedC = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
        parentFinish.resolve();
        const spawnedA = await spawningA;

        if (maxSessions === 3) {
          // Only 2 real sessions (A + B) existed under cap 3, so B must stay alive.
          expect(bridge.sessionCount).toBe(3);
          expect(() => bridge.getSessionSummary(idleB.sessionId)).not.toThrow();
        } else {
          // Exactly 2 real sessions (A + B) existed under cap 2, so C evicts B and succeeds.
          expect(bridge.sessionCount).toBe(2);
          expect(() => bridge.getSessionSummary(idleB.sessionId)).toThrow();
        }
        expect(() =>
          bridge.getSessionSummary(spawnedA.sessionId),
        ).not.toThrow();
        expect(() =>
          bridge.getSessionSummary(admittedC.sessionId),
        ).not.toThrow();
      } finally {
        parentFinish.resolve();
        await bridge.shutdown();
      }
    };

    await runScenario(3);
    await runScenario(2);
  });

  it('enumerates a cold restore id before it registers, so housekeeping can exclude its auxiliary dirs', async () => {
    const loadStarted = deferred<void>();
    const loadFinish = deferred<void>();
    const handle = makeChannel({
      loadSessionImpl: async () => {
        loadStarted.resolve();
        await loadFinish.promise;
        return {};
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      maxSessions: 4,
      sessionScope: 'thread',
      sessionReapIntervalMs: 0,
    });
    try {
      const restoring = bridge.loadSession({
        sessionId: 'cold-restore-pending',
        workspaceCwd: WS_A,
        clientId: 'restore-client',
      });
      await loadStarted.promise;

      // The daemon status snapshot only lists registered sessions; the
      // housekeeping accessor must also cover the pending registration.
      expect(
        bridge
          .getDaemonStatusSnapshot()
          .sessions.map((session) => session.sessionId),
      ).not.toContain('cold-restore-pending');
      expect(bridge.getLiveAndPendingSessionIds()).toContain(
        'cold-restore-pending',
      );

      loadFinish.resolve();
      await restoring;
      expect(bridge.getLiveAndPendingSessionIds()).toContain(
        'cold-restore-pending',
      );
    } finally {
      loadFinish.resolve();
      await bridge.shutdown();
    }
  });
});

describe('idle eviction local eligibility clauses', () => {
  function entry(
    overrides: Partial<IdleEvictionLocalState> = {},
  ): IdleEvictionLocalState {
    return {
      sessionId: 'idle-candidate',
      promptActive: false,
      pendingPermissionIds: new Set(),
      pendingInteractions: new Set(),
      midTurnMessageQueue: [],
      attachments: { hasInFlightWork: () => false },
      ...overrides,
    };
  }

  it('accepts a fully idle candidate', () => {
    expect(hasLocalIdleEvictionBlocker(entry(), new Map())).toBe(false);
  });

  it.each([
    ['a running prompt', { promptActive: true }],
    ['a goal turn', { goalTurnActive: true }],
    ['a dispatched branch source', { branchSourceCapacityHoldCount: 1 }],
    [
      'a parked deferred restore prompt',
      { deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]) },
    ],
    ['background tasks', { hasRunningBackgroundTasks: true }],
    [
      'pending permission requests',
      { pendingPermissionIds: new Set(['perm']) },
    ],
    ['pending interactions', { pendingInteractions: new Set(['question']) }],
    ['queued mid-turn input', { midTurnMessageQueue: ['queued'] }],
    [
      'in-flight attachment work',
      { attachments: { hasInFlightWork: () => true } },
    ],
  ])('blocks with %s', (_name, override) => {
    expect(hasLocalIdleEvictionBlocker(entry(override), new Map())).toBe(true);
  });

  it('blocks a session tracked for retirement', () => {
    expect(
      hasLocalIdleEvictionBlocker(entry(), new Map([['idle-candidate', true]])),
    ).toBe(true);
  });

  it('lets the idle-TTL path look past a parked deferred restore prompt, but no other blocker', () => {
    const parked = entry({
      deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
    });
    expect(hasLocalIdleEvictionBlocker(parked, new Map())).toBe(true);
    expect(
      hasLocalIdleEvictionBlocker(parked, new Map(), {
        ignoreParkedDeferredRestore: true,
      }),
    ).toBe(false);
    expect(
      hasLocalIdleEvictionBlocker(
        entry({
          deferredRestoreAskUserQuestionPrompts: new Map([['client', 'ask']]),
          promptActive: true,
        }),
        new Map(),
        { ignoreParkedDeferredRestore: true },
      ),
    ).toBe(true);
    expect(
      hasLocalIdleEvictionBlocker(parked, new Map([['idle-candidate', true]]), {
        ignoreParkedDeferredRestore: true,
      }),
    ).toBe(true);
  });
});
