/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxAutopilot,
  resolveInboxAutopilotConfig,
  type InboxAutopilotConfig,
} from './autopilot.js';
import { createInboxActionExecutor, InboxExecutionError } from './executor.js';
import * as fx from './inbox-fixtures.test-helper.js';
import { computeActionId } from './plan.js';
import type { TriageEvent } from './triage.js';

const { deferred, gh, mkEv, mkEvent, mkPr } = fx;

describe('resolveInboxAutopilotConfig', () => {
  it('defaults to disabled and clamps out-of-range settings', () => {
    expect(resolveInboxAutopilotConfig(undefined)).toEqual({
      enabled: false,
      intervalMs: 60_000,
      settleMs: 120_000,
      maxActionsPerTick: 10,
    });
    expect(
      resolveInboxAutopilotConfig({
        enabled: true,
        intervalMs: 1_000,
        settleMs: -5,
        maxActionsPerTick: 999,
      }),
    ).toEqual({
      enabled: true,
      intervalMs: 15_000,
      settleMs: 0,
      maxActionsPerTick: 50,
    });
    expect(
      resolveInboxAutopilotConfig({
        enabled: 'yes' as unknown as boolean,
        intervalMs: Number.NaN,
        settleMs: 999_999_999,
        maxActionsPerTick: 0,
      }),
    ).toEqual({
      enabled: false,
      intervalMs: 60_000,
      settleMs: 86_400_000,
      maxActionsPerTick: 1,
    });
  });
});

describe('createInboxAutopilot', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(opts?: {
    config?: Partial<InboxAutopilotConfig>;
    events?: TriageEvent[];
    trusted?: string[];
    now?: () => number;
    persistEnabled?: (enabled: boolean) => Promise<void>;
    archiveSession?: (
      rt: unknown,
      sessionId: string,
    ) => Promise<{ ok: true } | { ok: false; reason: string }>;
    inspect?: Parameters<typeof createInboxAutopilot>[0]['inspect'];
  }) {
    let currentTime = 500_000;
    const now = opts?.now ?? (() => currentTime);
    const events = opts?.events ?? [];
    const trusted = new Set(opts?.trusted ?? ['w1']);
    const archiveSession =
      opts?.archiveSession ?? vi.fn(async () => ({ ok: true as const }));
    const unarchiveSession = vi.fn(async () => ({ ok: true as const }));
    const dispatchPrompt = vi.fn(async () => ({ ok: true as const }));
    const executor = createInboxActionExecutor({
      now,
      getTrustedRuntime: (ws) => (trusted.has(ws) ? { ws } : undefined),
      isEventVersionCurrent: (id, ver) =>
        events.some((e) => e.id === id && e.version === ver),
      isSessionIdle: async () => true,
      hasActivePrWatch: async () => false,
      archiveSession,
      unarchiveSession,
      dispatchPrompt,
    });
    const config: Partial<InboxAutopilotConfig> = {
      enabled: true,
      intervalMs: 60_000,
      settleMs: 120_000,
      maxActionsPerTick: 10,
      ...opts?.config,
    };
    const inspect =
      opts?.inspect ??
      (async ({ workspaceId, sessionId }) => {
        const matched = events.filter(
          (e) => e.workspaceId === workspaceId && e.sessionId === sessionId,
        );
        return mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: matched.map((event) =>
            mkPr(event.id, {
              number: 100,
              url: gh(100),
              status: 'clear',
              signal: 'merged',
            }),
          ),
        });
      });
    const autopilot = createInboxAutopilot({
      getConfig: () => config,
      ...(opts?.persistEnabled ? { persistEnabled: opts.persistEnabled } : {}),
      events: () => events,
      trustedWorkspaceIds: () => trusted,
      inspect,
      executor,
      now,
    });
    return {
      autopilot,
      executor,
      events,
      archiveSession,
      dispatchPrompt,
      setTime: (t: number) => {
        currentTime = t;
      },
    };
  }

  it('does nothing when disabled, respects settleMs cooldown, and enforces all Layer 0 safety gates', async () => {
    const events: TriageEvent[] = [
      // Eligible: settled merged PR, no worktree, idle, trusted
      mkEvent({
        id: 'ok-1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-ok',
        occurredAt: 100_000,
      }),
      // Duplicate event for same session s-ok -> deduplicated to 1 archive
      mkEvent({
        id: 'ok-1-dup',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-ok',
        occurredAt: 100_000,
      }),
      // Too recent (within 120_000ms settleMs)
      mkEvent({
        id: 'recent',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-recent',
        occurredAt: 450_000,
      }),
      // Untrusted workspace
      mkEvent({
        id: 'untrusted',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w-untrusted',
        sessionId: 's-untrusted',
        occurredAt: 100_000,
      }),
      // Active worktree -> blocked by Layer 0 cluster
      mkEvent({
        id: 'wt',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-wt',
        occurredAt: 100_000,
      }),
      // Has open PR -> blocked by Layer 0 cluster
      mkEvent({
        id: 'open-pr',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-open',
        occurredAt: 100_000,
      }),
      // Busy session -> blocked by Layer 0 cluster
      mkEvent({
        id: 'busy',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-busy',
        occurredAt: 100_000,
      }),
      // Non-L0 event (pr_attention) -> never touched by Autopilot
      mkEvent({
        id: 'pr-att',
        kind: 'pr_attention',
        workspaceId: 'w1',
        sessionId: 's-att',
        occurredAt: 100_000,
      }),
      // Settled merged PR paired with unresolved turn_errored on same session -> blocked fail-closed
      mkEvent({
        id: 'err-merge',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-err',
        occurredAt: 100_000,
      }),
      mkEvent({
        id: 'err-sib',
        kind: 'turn_errored',
        workspaceId: 'w1',
        sessionId: 's-err',
        occurredAt: 100_000,
      }),
      // Settled merged PR paired with recent turn_completed within settleMs -> waits cooldown
      mkEvent({
        id: 'act-merge',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-recent-turn',
        occurredAt: 100_000,
      }),
      mkEvent({
        id: 'act-turn',
        kind: 'turn_completed',
        workspaceId: 'w1',
        sessionId: 's-recent-turn',
        occurredAt: 490_000,
      }),
      // Settled merged PR paired with settled benign turn_completed -> still eligible (s-ok)
      mkEvent({
        id: 'ok-turn',
        kind: 'turn_completed',
        workspaceId: 'w1',
        sessionId: 's-ok',
        occurredAt: 100_000,
      }),
    ];

    const disabled = setup({ config: { enabled: false }, events });
    expect(await disabled.autopilot.runTick()).toEqual([]);
    expect(disabled.archiveSession).not.toHaveBeenCalled();

    const { autopilot, executor, archiveSession, dispatchPrompt } = setup({
      events,
      inspect: async ({ workspaceId, sessionId }) => {
        if (sessionId === 's-wt') {
          return mkEv({
            workspaceId,
            sessionId: 's-wt',
            hasWorktree: true,
            worktreeRemoved: false,
            prs: [
              mkPr('wt', {
                number: 101,
                url: gh(101),
                status: 'clear',
                signal: 'merged',
              }),
            ],
          });
        }
        if (sessionId === 's-open') {
          return mkEv({
            workspaceId,
            sessionId: 's-open',
            hasWorktree: false,
            hasOpenPr: true,
            prs: [
              mkPr('open-pr', {
                number: 102,
                url: gh(102),
                status: 'clear',
                signal: 'merged',
              }),
            ],
          });
        }
        if (sessionId === 's-busy') {
          return mkEv({
            workspaceId,
            sessionId: 's-busy',
            state: 'busy',
            hasWorktree: false,
            prs: [
              mkPr('busy', {
                number: 103,
                url: gh(103),
                status: 'clear',
                signal: 'merged',
              }),
            ],
          });
        }
        const matched = events.filter(
          (e) => e.workspaceId === workspaceId && e.sessionId === sessionId,
        );
        return mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: matched.map((event) =>
            mkPr(event.id, {
              number: 104,
              url: gh(104),
              status: 'clear',
              signal: 'merged',
            }),
          ),
        });
      },
    });

    const results = await autopilot.runTick();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      sessionId: 's-ok',
      status: 'succeeded',
      source: 'autopilot',
      canUndo: true,
    });
    expect(archiveSession).toHaveBeenCalledTimes(1);
    expect(dispatchPrompt).not.toHaveBeenCalled();
    expect(autopilot.status().autoArchivedCount).toBe(1);

    // Undo prevents Autopilot from re-archiving s-ok on the next tick (anti-bounce)
    // and keeps autoArchivedCount aligned with persisted non-undone audit entries
    await executor.undo(results[0]!.executionId);
    expect(autopilot.status().autoArchivedCount).toBe(0);
    expect(await autopilot.runTick()).toEqual([]);
    expect(archiveSession).toHaveBeenCalledTimes(1);

    // Tick failure logs sanitized error name via onLog and records generic lastError
    const onLog = vi.fn();
    const failAuto = createInboxAutopilot({
      getConfig: () => ({ enabled: true }),
      events: () => {
        throw new RangeError('boom');
      },
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => undefined,
      executor,
      onLog,
    });
    expect(await failAuto.runTick()).toEqual([]);
    expect(failAuto.status().lastError).toBe('Autopilot tick failed');
    expect(onLog).toHaveBeenCalledWith(
      'Event Inbox Autopilot tick failed (RangeError)',
    );
  });

  it('caps actions per tick, enforces single-flight, fails closed on persist error, and cleans timers on stop', async () => {
    vi.useFakeTimers();
    const events = Array.from({ length: 5 }, (_, i) =>
      mkEvent({
        id: `m-${i}`,
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: `s-${i}`,
        occurredAt: 100_000,
      }),
    );
    const gate = deferred<void>();
    const persistEnabled = vi
      .fn<(enabled: boolean) => Promise<void>>()
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValue(undefined);
    const inspect = vi.fn(
      async ({ sessionId }: { workspaceId: string; sessionId: string }) => {
        const idx = Number(sessionId.slice(2));
        if (idx === 0) await gate.promise;
        return mkEv({
          sessionId,
          hasWorktree: false,
          prs: [
            mkPr(`m-${idx}`, {
              number: 200 + idx,
              url: gh(200 + idx),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        });
      },
    );
    const { autopilot, archiveSession } = setup({
      config: { enabled: false, intervalMs: 15_000, maxActionsPerTick: 2 },
      events,
      persistEnabled,
      inspect,
    });
    autopilot.start();

    // Failed persistEnabled must NOT flip memory state
    await expect(autopilot.setEnabled(true)).rejects.toThrow('disk full');
    expect(autopilot.status().enabled).toBe(false);

    // Successful persistEnabled turns autopilot on and schedules timer
    const onStatus = await autopilot.setEnabled(true);
    expect(onStatus.enabled).toBe(true);
    expect(onStatus.nextTickAt).toBeDefined();

    // External settings edit still takes effect after a UI toggle and reconciles timers
    let extEnabled = false;
    const extAutopilot = createInboxAutopilot({
      getConfig: () => ({ enabled: extEnabled, intervalMs: 15_000 }),
      persistEnabled: async (next) => {
        extEnabled = next;
      },
      events: () => [],
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => undefined,
      executor: setup().executor,
    });
    extAutopilot.start();
    expect(extAutopilot.status().nextTickAt).toBeUndefined();
    extEnabled = true;
    expect(extAutopilot.status()).toMatchObject({
      enabled: true,
      nextTickAt: expect.any(Number),
    });
    extEnabled = false;
    const extOff = extAutopilot.status();
    expect(extOff.enabled).toBe(false);
    expect(extOff.nextTickAt).toBeUndefined();
    await extAutopilot.stop();

    // Single-flight: concurrent runTick calls share one in-flight execution,
    // and bounded inspection stops after reaching maxActionsPerTick (2 of 5)
    const p1 = autopilot.runTick();
    const p2 = autopilot.runTick();
    expect(autopilot.status().running).toBe(true);
    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toHaveLength(2);
    expect(r2).toBe(r1);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(archiveSession).toHaveBeenCalledTimes(2);
    expect(autopilot.status().autoArchivedCount).toBe(2);

    // Clean stop clears timers and prevents further ticks
    await autopilot.stop();
    expect(autopilot.status().nextTickAt).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    await expect(autopilot.setEnabled(false)).rejects.toThrow(
      InboxExecutionError,
    );
  });

  it('reuses boot initialConfig without calling getConfig, fails closed on throwing getConfig, isolates actionId namespace, and blocks concurrent undo TOCTOU', async () => {
    vi.useFakeTimers();
    const getConfig = vi.fn(() => {
      throw new Error('settings unavailable');
    });
    const bootOff = createInboxAutopilot({
      initialConfig: undefined,
      getConfig,
      events: () => [],
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => undefined,
      executor: setup().executor,
    });
    bootOff.start();
    expect(getConfig).not.toHaveBeenCalled();
    // Subsequent live call fails closed without throwing
    expect(bootOff.status().enabled).toBe(false);
    expect(getConfig).toHaveBeenCalledTimes(1);
    await bootOff.stop();

    const getConfigOn = vi.fn(() => ({ enabled: true, intervalMs: 15_000 }));
    const bootOn = createInboxAutopilot({
      initialConfig: { enabled: true, intervalMs: 15_000 },
      getConfig: getConfigOn,
      events: () => [],
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => undefined,
      executor: setup().executor,
    });
    bootOn.start();
    expect(getConfigOn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    await bootOn.stop();

    // Disjoint actionId namespace: an autopilot tick does not evict a pending manual candidate
    const ev = mkEvent({
      id: 'shared-1',
      kind: 'pr_merged_cleanup',
      workspaceId: 'w1',
      sessionId: 's-shared',
      occurredAt: 100_000,
    });
    const archiveFailOnce = vi
      .fn<
        (
          rt: unknown,
          sessionId: string,
        ) => Promise<{ ok: true } | { ok: false; reason: string }>
      >()
      .mockResolvedValueOnce({ ok: false, reason: 'momentarily busy' })
      .mockResolvedValueOnce({ ok: true });
    const shared = setup({
      events: [ev],
      archiveSession: archiveFailOnce,
    });
    const manualId = computeActionId({
      kind: 'archive_session',
      workspaceId: 'w1',
      sessionId: 's-shared',
      eventId: 'shared-1',
      eventVersion: ev.version,
    });
    shared.executor.registerCandidates([
      {
        actionId: manualId,
        kind: 'archive_session',
        workspaceId: 'w1',
        sessionId: 's-shared',
        eventId: 'shared-1',
        eventVersion: ev.version,
        title: 'Manual archive',
        reason: 'User approved',
        issuedAt: 500_000,
      },
    ]);
    const autoRes = await shared.autopilot.runTick();
    expect(autoRes[0]).toMatchObject({ status: 'failed', source: 'autopilot' });
    expect(autoRes[0]!.actionId).not.toBe(manualId);
    const [manualRes] = await shared.executor.execute({
      actionIds: [manualId],
      confirmed: true,
    });
    expect(manualRes).toMatchObject({ status: 'succeeded' });

    // Concurrent undo during inspect() await prevents autopilot from re-archiving
    const inspectGate = deferred<void>();
    const race = setup({
      events: [ev],
      inspect: async ({ workspaceId, sessionId }) => {
        await inspectGate.promise;
        return mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: [
            mkPr('shared-1', {
              number: 300,
              url: gh(300),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        });
      },
    });
    // Pre-archive manually so user can undo while autopilot inspect() is suspended
    race.executor.registerCandidates([
      {
        actionId: 'pre-arch',
        kind: 'archive_session',
        workspaceId: 'w1',
        sessionId: 's-shared',
        eventId: 'shared-1',
        eventVersion: ev.version,
        title: 'Pre-archive',
        reason: 'test',
        issuedAt: 500_000,
      },
    ]);
    const [pre] = await race.executor.execute({
      actionIds: ['pre-arch'],
      confirmed: true,
    });
    const tickPromise = race.autopilot.runTick();
    await race.executor.undo(pre!.executionId);
    inspectGate.resolve();
    expect(await tickPromise).toEqual([]);
    expect(race.archiveSession).toHaveBeenCalledTimes(1);

    // Toggle Off -> On while a tick is in flight re-arms the timer once the tick settles
    const rearmGate = deferred<void>();
    const rearm = setup({
      config: { enabled: true, intervalMs: 15_000 },
      events: [ev],
      persistEnabled: async () => undefined,
      inspect: async ({ workspaceId, sessionId }) => {
        await rearmGate.promise;
        return mkEv({ workspaceId, sessionId, hasWorktree: true });
      },
    });
    rearm.autopilot.start();
    const flying = rearm.autopilot.runTick();
    await rearm.autopilot.setEnabled(false);
    await rearm.autopilot.setEnabled(true);
    rearmGate.resolve();
    await flying;
    expect(rearm.autopilot.status().nextTickAt).toBeDefined();
    await rearm.autopilot.stop();
  });
});
