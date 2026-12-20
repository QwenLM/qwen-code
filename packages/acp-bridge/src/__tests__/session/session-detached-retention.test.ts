/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { BridgeSession } from '../../bridgeTypes.js';
import { describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import {
  ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM,
  ACTIVE_WORK_HEARTBEAT_META_KEY,
  ACTIVE_WORK_HEARTBEAT_VERSION,
  ACTIVE_WORK_HOLD_CATEGORIES,
  LOAD_REPLAY_META_KEY,
} from '../../bridgeTypes.js';
import { SESSION_PROMPT_RECONCILIATION_META_KEY } from '@qwen-code/qwen-code-core';
import {
  SERVE_CONTROL_EXT_METHODS,
  SessionRestoreTimeoutError,
} from '../../status.js';
import { SessionLimitExceededError } from '../../bridgeErrors.js';
import { orderDetachedRetainedSessions } from '../../session-detached-retention.js';
import { makeBridge, makeChannel, WS_A } from '../../internal/testUtils.js';

const prompt = (sessionId: string) => ({
  sessionId,
  prompt: [{ type: 'text' as const, text: 'settle this turn' }],
});

describe('detached session retention', () => {
  it('reattaches warm and starts a fresh TTL after the next detach', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 1_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(900);
      expect(bridge.sessionCount).toBe(1);

      const warm = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
      });
      expect(warm.attached).toBe(true);
      await vi.advanceTimersByTimeAsync(600);
      expect(bridge.sessionCount).toBe(1);

      await bridge.detachClient(session.sessionId, warm.clientId);
      await vi.advanceTimersByTimeAsync(900);
      expect(bridge.sessionCount).toBe(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('replaces a prompt-settled deadline with a full last-detach grace', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 1_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.sendPrompt(session.sessionId, prompt(session.sessionId));
      await vi.advanceTimersByTimeAsync(600);
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(600);

      expect(bridge.sessionCount).toBe(1);
      const warm = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
      });
      expect(warm.attached).toBe(true);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('closes the fifth detached entry without evicting the first four', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const sessions: BridgeSession[] = [];
      for (let index = 0; index < 5; index++) {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        });
        await bridge.sendPrompt(session.sessionId, {
          sessionId: session.sessionId,
          prompt: [{ type: 'text' as const, text: `question ${index}` }],
        });
        await bridge.detachClient(session.sessionId, session.clientId);
        sessions.push(session);
      }
      expect(bridge.sessionCount).toBe(4);
      for (const session of sessions.slice(0, 4)) {
        const warm = await bridge.loadSession({
          sessionId: session.sessionId,
          workspaceCwd: WS_A,
        });
        expect(warm.attached).toBe(true);
        await bridge.detachClient(session.sessionId, warm.clientId);
      }
      expect(() => bridge.getSessionSummary(sessions[4]!.sessionId)).toThrow();
      expect(bridge.sessionCount).toBe(4);
    } finally {
      await bridge.shutdown();
    }
  });

  it('reserves admission headroom when maxSessions is already full', async () => {
    const bridge = makeBridge({
      channelFactory: async () => makeChannel().channel,
      sessionPromptSettledCloseGraceMs: 60_000,
      maxSessions: 1,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(session.sessionId, session.clientId);
      expect(bridge.sessionCount).toBe(0);
      const replacement = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '20000000-0000-4000-8000-000000000001',
      });
      expect(replacement.attached).toBe(false);
      expect(bridge.sessionCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('releases detached entries under memory pressure but not an attached session', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      for (let index = 0; index < 2; index++) {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        });
        await bridge.detachClient(session.sessionId, session.clientId);
      }
      const attached = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '10000000-0000-4000-8000-000000000002',
      });
      await bridge.releaseDetachedRetainedSessions!();
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(attached.sessionId).clientCount).toBe(1);
    } finally {
      await bridge.shutdown();
    }
  });

  it('rechecks attachment after awaiting an earlier pressure close', async () => {
    let conditionalCloseCalls = 0;
    let probeStarted = false;
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'active-work-agent', version: '0' },
        authMethods: [],
        agentCapabilities: {},
        _meta: {
          [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
            v: ACTIVE_WORK_HEARTBEAT_VERSION,
            intervalMs: 1_000,
            categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
          },
        },
      }),
      extMethodImpl: async (method, params) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
        if (params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true) {
          conditionalCloseCalls++;
          if (conditionalCloseCalls === 1) {
            probeStarted = true;
            await probeGate;
          }
        }
        return { closed: true, holds: [] };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const sessions = await Promise.all(
        [1, 2].map((index) =>
          bridge.spawnOrAttach({
            workspaceCwd: WS_A,
            sessionId: `30000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          }),
        ),
      );
      for (const session of sessions) {
        await bridge.detachClient(session.sessionId, session.clientId);
      }
      expect(bridge.sessionCount).toBe(2);

      const release = bridge.releaseDetachedRetainedSessions!();
      await vi.waitFor(() => expect(probeStarted).toBe(true));
      const second = sessions[1]!;
      const warm = await bridge.loadSession({
        sessionId: second.sessionId,
        workspaceCwd: WS_A,
      });
      expect(warm.attached).toBe(true);
      releaseProbe();
      await release;

      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(second.sessionId).clientCount).toBe(1);
      expect(conditionalCloseCalls).toBe(1);
    } finally {
      releaseProbe();
      await bridge.shutdown();
    }
  });

  it('keeps reset severing on the immediate conditional-close path', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      bridge.setSessionResetPending!(session.sessionId);
      expect(await bridge.severSessionClients!(session.sessionId)).toBe(true);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
    }
  });

  it('moves reconciliation metadata out of every public restore state', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          keep: 'public',
          [LOAD_REPLAY_META_KEY]: {
            v: 1,
            anchorRecordId: 'ReplayId',
            hasMore: true,
            updates: [
              {
                sessionUpdate: 'user_message_chunk',
                content: { type: 'text', text: 'private history' },
              },
            ],
          },
          [SESSION_PROMPT_RECONCILIATION_META_KEY]: {
            v: 1,
            promptId: 'dangling',
            at: 1,
            latestOtherTerminalAt: 0,
            wedgedOtherTerminal: false,
            outcome: 'completed',
          },
        },
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const target = {
        v: 1 as const,
        promptId: 'dangling',
        at: 1,
        latestOtherTerminalAt: 0,
        wedgedOtherTerminal: false,
      };
      const restored = await bridge.loadSession({
        sessionId: 'dangling-session',
        workspaceCwd: WS_A,
        historyReplay: 'response',
        historyPageSize: 200,
        promptReconciliationTarget: target,
      });
      const expectedMeta = { _meta: { keep: 'public' } };
      expect(restored.state).toEqual(expectedMeta);
      expect(restored.promptTerminalReconciliation).toBeDefined();
      expect(Object.keys(restored)).not.toContain(
        'promptTerminalReconciliation',
      );
      expect(JSON.stringify(restored)).not.toContain(
        'promptTerminalReconciliation',
      );
      expect(restored.historyAnchorRecordId).toBe('ReplayId');
      expect(restored.historyHasMore).toBe(true);
      expect(restored.compactedReplay).toHaveLength(1);
      expect(handle.agent.loadSessionCalls[0]?._meta).toMatchObject({
        [SESSION_PROMPT_RECONCILIATION_META_KEY]: target,
      });

      await bridge.detachClient(restored.sessionId, restored.clientId);
      const warm = await bridge.loadSession({
        sessionId: restored.sessionId,
        workspaceCwd: WS_A,
      });
      expect(warm.state).toEqual(expectedMeta);
      expect(warm.promptTerminalReconciliation).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('strips private reconciliation metadata and rejects mismatched target fields', async () => {
    const handle = makeChannel({
      loadSessionImpl: () => ({
        _meta: {
          keep: 'public',
          [SESSION_PROMPT_RECONCILIATION_META_KEY]: {
            v: 1,
            promptId: 'dangling',
            at: 2,
            latestOtherTerminalAt: 0,
            wedgedOtherTerminal: false,
            outcome: 'completed',
          },
        },
      }),
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const mismatched = await bridge.loadSession({
        sessionId: 'mismatched-target',
        workspaceCwd: WS_A,
        promptReconciliationTarget: {
          v: 1,
          promptId: 'dangling',
          at: 1,
          latestOtherTerminalAt: 0,
          wedgedOtherTerminal: false,
        },
      });
      expect(mismatched.state).toEqual({ _meta: { keep: 'public' } });
      expect(mismatched.promptTerminalReconciliation).toBeUndefined();
      expect(
        Object.prototype.hasOwnProperty.call(
          mismatched,
          'promptTerminalReconciliation',
        ),
      ).toBe(false);

      const unsolicited = await bridge.loadSession({
        sessionId: 'unsolicited-reconciliation',
        workspaceCwd: WS_A,
      });
      expect(unsolicited.state).toEqual({ _meta: { keep: 'public' } });
      expect(unsolicited.promptTerminalReconciliation).toBeUndefined();
    } finally {
      await bridge.shutdown();
    }
  });

  it('enforces the four-entry detached cap synchronously across concurrent detaches', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 60_000,
    });
    try {
      const sessions = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          bridge.spawnOrAttach({
            workspaceCwd: WS_A,
            sessionId: `40000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
          }),
        ),
      );
      await Promise.all(
        sessions.map((session) =>
          bridge.detachClient(session.sessionId, session.clientId),
        ),
      );
      expect(bridge.sessionCount).toBe(4);
    } finally {
      await bridge.shutdown();
    }
  });

  it('frees the detached-retention cap slot if grace expiry close is refused by a child hold', async () => {
    vi.useFakeTimers();
    let refuseFirstExpiry = true;
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'active-work-agent', version: '0' },
        authMethods: [],
        agentCapabilities: {},
        _meta: {
          [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
            v: ACTIVE_WORK_HEARTBEAT_VERSION,
            intervalMs: 60_000,
            categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
          },
        },
      }),
      extMethodImpl: async (method, params) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
        if (
          params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
          refuseFirstExpiry
        ) {
          refuseFirstExpiry = false;
          return { closed: false, holds: ['background_shells'] };
        }
        return { closed: true, holds: [] };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 1_000,
    });
    try {
      const held = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '50000000-0000-4000-8000-000000000000',
      });
      await bridge.detachClient(held.sessionId, held.clientId);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(bridge.sessionCount).toBe(1);

      for (let index = 1; index <= 4; index++) {
        const session = await bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: `50000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        });
        await bridge.detachClient(session.sessionId, session.clientId);
      }
      // The expired held entry must not occupy one of the 4 detached-retention slots.
      expect(bridge.sessionCount).toBe(5);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('orders unstamped detached entries ahead of stamped ones for eviction', () => {
    const ordered = orderDetachedRetainedSessions([
      {
        sessionId: 'newer',
        promptSettledAt: 200,
        promptSettledCloseTimer: undefined,
        detachedRetention: true,
      },
      {
        sessionId: 'unstamped',
        promptSettledAt: null,
        promptSettledCloseTimer: undefined,
        detachedRetention: true,
      },
      {
        sessionId: 'older',
        promptSettledAt: 100,
        promptSettledCloseTimer: undefined,
        detachedRetention: true,
      },
    ]);
    expect(ordered.map((entry) => entry.sessionId)).toEqual([
      'unstamped',
      'older',
      'newer',
    ]);
  });

  it('retains a session across trailing anonymous subscriber disconnect', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 1_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const subscriber = bridge
        .subscribeEvents(session.sessionId)
        [Symbol.asyncIterator]();
      const nextEvent = subscriber.next();
      await bridge.detachClient(session.sessionId, session.clientId);
      expect(bridge.sessionCount).toBe(1);

      await subscriber.return?.();
      await nextEvent.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(600);
      expect(bridge.sessionCount).toBe(1);

      const warm = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
      });
      expect(warm.attached).toBe(true);

      await bridge.detachClient(session.sessionId, warm.clientId);
      await vi.advanceTimersByTimeAsync(1_100);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('keeps 36s and 64s return gaps warm under the 90s production default', async () => {
    vi.useFakeTimers();
    const handle = makeChannel();
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 90_000,
    });
    try {
      const session = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      await bridge.detachClient(session.sessionId, session.clientId);
      await vi.advanceTimersByTimeAsync(36_000);
      const after36s = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
      });
      expect(after36s.attached).toBe(true);

      await bridge.detachClient(session.sessionId, after36s.clientId);
      await vi.advanceTimersByTimeAsync(64_000);
      const after64s = await bridge.loadSession({
        sessionId: session.sessionId,
        workspaceCwd: WS_A,
      });
      expect(after64s.attached).toBe(true);

      await bridge.detachClient(session.sessionId, after64s.clientId);
      await vi.advanceTimersByTimeAsync(91_000);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('closes immediately on last detach when the owning channel is condemned', async () => {
    vi.useFakeTimers();
    const handle = makeChannel({
      loadSessionImpl: () => new Promise(() => {}),
    });
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => handle.channel,
      sessionRestoreTimeoutMs: 20,
      sessionPromptSettledCloseGraceMs: 90_000,
    });
    try {
      const active = await bridge.spawnOrAttach({ workspaceCwd: WS_A });
      const timedOut = bridge
        .loadSession({ sessionId: 'condemn-trigger', workspaceCwd: WS_A })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await timedOut).toBeInstanceOf(SessionRestoreTimeoutError);

      await bridge.detachClient(active.sessionId, active.clientId);
      expect(bridge.sessionCount).toBe(0);
    } finally {
      await bridge.shutdown();
      vi.useRealTimers();
    }
  });

  it('evicts the oldest detached-retained entry to admit a new session at maxSessions', async () => {
    const handle = makeChannel();
    const bridge = makeBridge({
      sessionScope: 'thread',
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 90_000,
      maxSessions: 2,
    });
    try {
      const retained = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '60000000-0000-4000-8000-000000000001',
      });
      await bridge.detachClient(retained.sessionId, retained.clientId);
      const active = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '60000000-0000-4000-8000-000000000002',
      });
      expect(bridge.sessionCount).toBe(2);

      const admitted = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '60000000-0000-4000-8000-000000000003',
      });
      expect(admitted.attached).toBe(false);
      expect(bridge.sessionCount).toBe(2);
      expect(() => bridge.getSessionSummary(retained.sessionId)).toThrow();
      expect(bridge.getSessionSummary(active.sessionId).clientCount).toBe(1);

      await expect(
        bridge.spawnOrAttach({
          workspaceCwd: WS_A,
          sessionId: '60000000-0000-4000-8000-000000000004',
        }),
      ).rejects.toBeInstanceOf(SessionLimitExceededError);
    } finally {
      await bridge.shutdown();
    }
  });

  it('preserves a detached entry whose child reports held work during pressure reclamation', async () => {
    let heldSessionId: string | undefined;
    const handle = makeChannel({
      initializeImpl: () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'active-work-agent', version: '0' },
        authMethods: [],
        agentCapabilities: {},
        _meta: {
          [ACTIVE_WORK_HEARTBEAT_META_KEY]: {
            v: ACTIVE_WORK_HEARTBEAT_VERSION,
            intervalMs: 60_000,
            categories: [...ACTIVE_WORK_HOLD_CATEGORIES],
          },
        },
      }),
      extMethodImpl: async (method, params) => {
        if (method !== SERVE_CONTROL_EXT_METHODS.sessionClose) return {};
        if (
          params[ACTIVE_WORK_CLOSE_IF_UNHELD_PARAM] === true &&
          params['sessionId'] === heldSessionId
        ) {
          return { closed: false, holds: ['background_shells'] };
        }
        return { closed: true, holds: [] };
      },
    });
    const bridge = makeBridge({
      channelFactory: async () => handle.channel,
      sessionPromptSettledCloseGraceMs: 90_000,
    });
    try {
      const held = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '70000000-0000-4000-8000-000000000001',
      });
      heldSessionId = held.sessionId;
      const idle = await bridge.spawnOrAttach({
        workspaceCwd: WS_A,
        sessionId: '70000000-0000-4000-8000-000000000002',
      });
      await bridge.detachClient(held.sessionId, held.clientId);
      await bridge.detachClient(idle.sessionId, idle.clientId);
      expect(bridge.sessionCount).toBe(2);

      await bridge.releaseDetachedRetainedSessions!();
      expect(bridge.sessionCount).toBe(1);
      expect(bridge.getSessionSummary(held.sessionId).clientCount).toBe(0);
      expect(() => bridge.getSessionSummary(idle.sessionId)).toThrow();
    } finally {
      await bridge.shutdown();
    }
  });
});
