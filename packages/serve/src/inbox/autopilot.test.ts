/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createInboxAutopilot,
  createInboxAutopilotTargetValidator,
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
    ) => Promise<
      { ok: true; maintenanceError?: string } | { ok: false; reason: string }
    >;
    inspect?: Parameters<typeof createInboxAutopilot>[0]['inspect'];
    revalidateAutopilotCandidate?: Parameters<
      typeof createInboxActionExecutor
    >[0]['revalidateAutopilotCandidate'];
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
      ...(opts?.revalidateAutopilotCandidate
        ? { revalidateAutopilotCandidate: opts.revalidateAutopilotCandidate }
        : {}),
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
      ...(opts?.persistEnabled
        ? {
            persistEnabled: async (enabled: boolean) => {
              await opts.persistEnabled!(enabled);
              config.enabled = enabled;
            },
          }
        : {}),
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

  it('records sanitized maintenance detail on a succeeded autopilot archive audit', async () => {
    const events = [
      mkEvent({
        id: 'maint-1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-maint',
        occurredAt: 100_000,
      }),
    ];
    const { autopilot, executor } = setup({
      events,
      archiveSession: vi.fn(async () => ({
        ok: true as const,
        maintenanceError: 'scheduled task update failed',
      })),
      inspect: async ({ workspaceId, sessionId }) =>
        mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: [
            mkPr('maint-1', {
              number: 700,
              url: gh(700),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        }),
    });
    const results = await autopilot.runTick();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      status: 'succeeded',
      detail: 'scheduled task update failed',
    });
    expect(executor.listAudit()[0]).toMatchObject({
      status: 'succeeded',
      canUndo: true,
      detail: 'scheduled task update failed',
    });
  });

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

  it('hot-enables and hot-disables via external settings edits through the always-armed watcher', async () => {
    vi.useFakeTimers();
    const extEvents = [
      mkEvent({
        id: 'ext-1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-ext',
        occurredAt: 100_000,
      }),
    ];
    let extEnabled = false;
    const extArchive = vi.fn(async () => ({ ok: true as const }));
    const extExec = createInboxActionExecutor({
      now: () => 500_000,
      getTrustedRuntime: (ws) => (ws === 'w1' ? { ws } : undefined),
      isEventVersionCurrent: (id, ver) =>
        extEvents.some((e) => e.id === id && e.version === ver),
      isSessionIdle: async () => true,
      hasActivePrWatch: async () => false,
      archiveSession: extArchive,
      unarchiveSession: async () => ({ ok: true as const }),
      dispatchPrompt: async () => ({ ok: true as const }),
    });
    const extAutopilot = createInboxAutopilot({
      initialConfig: { enabled: false, intervalMs: 15_000 },
      getConfig: () => ({ enabled: extEnabled, intervalMs: 15_000 }),
      events: () => extEvents,
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async ({ workspaceId, sessionId }) =>
        mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: [
            mkPr('ext-1', {
              number: 400,
              url: gh(400),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        }),
      executor: extExec,
      now: () => 500_000,
    });
    const flushMicrotasks = async () => {
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    extAutopilot.start();
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(extArchive).not.toHaveBeenCalled();
    extEnabled = true;
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(extArchive).toHaveBeenCalledTimes(1);
    expect(extAutopilot.status().autoArchivedCount).toBe(1);
    extEnabled = false;
    await vi.advanceTimersByTimeAsync(15_000);
    await flushMicrotasks();
    expect(extArchive).toHaveBeenCalledTimes(1);
    await extAutopilot.stop();
  });

  it('rejects setEnabled with 409 when effective config stays overridden and fails closed when re-read throws', async () => {
    vi.useFakeTimers();
    const events = [
      mkEvent({
        id: 'ov-1',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-ov',
        occurredAt: 100_000,
      }),
    ];
    const archive = vi.fn(async () => ({ ok: true as const }));
    const executor = createInboxActionExecutor({
      now: () => 500_000,
      getTrustedRuntime: (ws) => (ws === 'w1' ? { ws } : undefined),
      isEventVersionCurrent: (id, ver) =>
        events.some((e) => e.id === id && e.version === ver),
      isSessionIdle: async () => true,
      hasActivePrWatch: async () => false,
      archiveSession: archive,
      unarchiveSession: async () => ({ ok: true as const }),
      dispatchPrompt: async () => ({ ok: true as const }),
    });
    let writes = 0;
    const overridden = createInboxAutopilot({
      initialConfig: { enabled: false, intervalMs: 15_000 },
      getConfig: () => ({ enabled: false, intervalMs: 15_000 }),
      persistEnabled: async () => {
        writes += 1;
      },
      events: () => events,
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async ({ workspaceId, sessionId }) =>
        mkEv({
          workspaceId,
          sessionId,
          hasWorktree: false,
          prs: [
            mkPr('ov-1', {
              number: 600,
              url: gh(600),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        }),
      executor,
      now: () => 500_000,
    });
    overridden.start();
    await expect(overridden.setEnabled(true)).rejects.toMatchObject({
      status: 409,
    });
    expect(writes).toBe(1);
    expect(overridden.status().enabled).toBe(false);
    await vi.advanceTimersByTimeAsync(15_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(archive).not.toHaveBeenCalled();
    await overridden.stop();

    const unreadable = createInboxAutopilot({
      getConfig: () => {
        throw new Error('settings unavailable');
      },
      persistEnabled: async () => undefined,
      events: () => events,
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => undefined,
      executor,
    });
    await expect(unreadable.setEnabled(false)).rejects.toMatchObject({
      status: 409,
    });
  });

  it('backs off a persistently failing target so eligible sessions still run within maxActionsPerTick', async () => {
    let nowMs = 500_000;
    const events = ['s-a', 's-b', 's-c'].map((sessionId, i) =>
      mkEvent({
        id: `f-${i}`,
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId,
        occurredAt: 100_000,
      }),
    );
    let aFailures = 0;
    const archiveSession = vi.fn(async (_rt: unknown, sessionId: string) => {
      if (sessionId === 's-a' && aFailures < 2) {
        aFailures += 1;
        return { ok: false as const, reason: 'locked' };
      }
      const archivedIndex = events.findIndex(
        (event) => event.sessionId === sessionId,
      );
      if (archivedIndex >= 0) events.splice(archivedIndex, 1);
      return { ok: true as const };
    });
    const { autopilot } = setup({
      config: { enabled: true, intervalMs: 60_000, maxActionsPerTick: 1 },
      events,
      archiveSession,
      now: () => nowMs,
    });
    const results: Array<[string, string]> = [];
    for (const step of [0, 60_000, 60_000, 60_000, 120_000]) {
      nowMs += step;
      const [result] = await autopilot.runTick();
      results.push([result!.sessionId, result!.status]);
    }
    expect(results).toEqual([
      ['s-a', 'failed'],
      ['s-b', 'succeeded'],
      ['s-a', 'failed'],
      ['s-c', 'succeeded'],
      ['s-a', 'succeeded'],
    ]);
    expect(archiveSession.mock.calls.map((call) => call[1])).toEqual([
      's-a',
      's-b',
      's-a',
      's-c',
      's-a',
    ]);
  });

  it('revalidates autopilot candidates inside the executor lock with fresh evidence', async () => {
    const events = [
      mkEvent({
        id: 'rv-a',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-a',
        summary: 'Pull request merged #500',
        occurredAt: 100_000,
      }),
      mkEvent({
        id: 'rv-b',
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId: 's-b',
        summary: 'Pull request merged #501',
        occurredAt: 100_000,
      }),
    ];
    let aWatching = false;
    const liveEvidence = async (target: {
      workspaceId: string;
      sessionId: string;
    }) => {
      const prNumber = target.sessionId === 's-a' ? 500 : 501;
      const eventId = target.sessionId === 's-a' ? 'rv-a' : 'rv-b';
      return mkEv({
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        hasWorktree: false,
        ...(target.sessionId === 's-a' && aWatching ? { watching: true } : {}),
        prs: [
          mkPr(eventId, {
            number: prNumber,
            url: gh(prNumber),
            status: 'clear',
            signal: 'merged',
          }),
        ],
      });
    };
    const validator = createInboxAutopilotTargetValidator({
      events: () => events,
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: (target) =>
        liveEvidence({
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
        }),
      now: () => 500_000,
      settleMs: () => 120_000,
    });
    const archiveSession = vi.fn(async (_rt: unknown, _sessionId: string) => ({
      ok: true as const,
    }));
    const { autopilot } = setup({
      events,
      archiveSession,
      revalidateAutopilotCandidate: validator,
      inspect: async (target) => {
        if (target.sessionId === 's-b') aWatching = true;
        return liveEvidence(target);
      },
    });
    const results = await autopilot.runTick();
    expect(results.map((r) => [r.sessionId, r.status])).toEqual([
      ['s-a', 'skipped_stale'],
      ['s-b', 'succeeded'],
    ]);
    expect(archiveSession).toHaveBeenCalledTimes(1);
    expect(archiveSession.mock.calls[0]![1]).toBe('s-b');
    expect(results[1]!.title).toBe('Auto-archive merged session (#501)');
  });

  it('rejects autopilot targets when watch, worktree, open PR, or sibling attention appears during batch checks', async () => {
    for (const mutation of [
      'watching',
      'worktree',
      'openPr',
      'attention',
    ] as const) {
      const events = [
        mkEvent({
          id: 'mut-a',
          kind: 'pr_merged_cleanup',
          workspaceId: 'w1',
          sessionId: 's-a',
          summary: 'Pull request merged #700',
          occurredAt: 100_000,
        }),
        mkEvent({
          id: 'mut-b',
          kind: 'pr_merged_cleanup',
          workspaceId: 'w1',
          sessionId: 's-b',
          summary: 'Pull request merged #701',
          occurredAt: 100_000,
        }),
      ];
      let mutated = false;
      const inspect = async (target: {
        workspaceId: string;
        sessionId: string;
      }) => {
        if (target.sessionId === 's-b') mutated = true;
        const isA = target.sessionId === 's-a';
        if (isA && mutated && mutation === 'attention') {
          events.push(
            mkEvent({
              id: 'mut-att',
              kind: 'pr_attention',
              workspaceId: 'w1',
              sessionId: 's-a',
              summary: 'Pull request needs attention #700',
              occurredAt: 100_000,
            }),
          );
        }
        const prNumber = isA ? 700 : 701;
        return mkEv({
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
          hasWorktree: isA && mutated && mutation === 'worktree',
          ...(isA && mutated && mutation === 'openPr'
            ? { hasOpenPr: true }
            : {}),
          ...(isA && mutated && mutation === 'watching'
            ? { watching: true }
            : {}),
          prs: [
            mkPr(isA ? 'mut-a' : 'mut-b', {
              number: prNumber,
              url: gh(prNumber),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        });
      };
      const validator = createInboxAutopilotTargetValidator({
        events: () => events,
        trustedWorkspaceIds: () => new Set(['w1']),
        inspect,
        now: () => 500_000,
        settleMs: () => 120_000,
      });
      const archiveSession = vi.fn(
        async (_rt: unknown, _sessionId: string) => ({ ok: true as const }),
      );
      const { autopilot } = setup({
        events,
        archiveSession,
        revalidateAutopilotCandidate: validator,
        inspect,
      });
      const results = await autopilot.runTick();
      expect(results.map((r) => [r.sessionId, r.status])).toEqual([
        ['s-a', 'skipped_stale'],
        ['s-b', 'succeeded'],
      ]);
      expect(archiveSession).toHaveBeenCalledTimes(1);
      expect(archiveSession.mock.calls[0]![1]).toBe('s-b');
    }
  });

  it('does not archive when autopilot is disabled during the lock-time revalidation', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const ev = mkEvent({
      id: 'dis-1',
      kind: 'pr_merged_cleanup',
      workspaceId: 'w1',
      sessionId: 's-dis',
      occurredAt: 100_000,
    });
    const archiveSession = vi.fn(async () => ({ ok: true as const }));
    const { autopilot } = setup({
      events: [ev],
      archiveSession,
      persistEnabled: async () => {},
      revalidateAutopilotCandidate: async () => {
        started.resolve();
        await gate.promise;
        return true;
      },
    });
    const tick = autopilot.runTick();
    await started.promise;
    await autopilot.setEnabled(false);
    gate.resolve();
    const results = await tick;
    expect(archiveSession).not.toHaveBeenCalled();
    expect(results[0]?.status).toBe('skipped_stale');
  });

  it('does not archive when external settings disable autopilot during lock-time revalidation', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    let enabled = true;
    const ev = mkEvent({
      id: 'ext-1',
      kind: 'pr_merged_cleanup',
      workspaceId: 'w1',
      sessionId: 's-ext',
      occurredAt: 100_000,
    });
    const archiveSession = vi.fn(async () => ({ ok: true as const }));
    const validator = createInboxAutopilotTargetValidator({
      events: () => [ev],
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect: async () => {
        started.resolve();
        await gate.promise;
        return mkEv({
          workspaceId: 'w1',
          sessionId: 's-ext',
          hasWorktree: false,
          prs: [
            mkPr('ext-1', {
              number: 900,
              url: gh(900),
              status: 'clear',
              signal: 'merged',
            }),
          ],
        });
      },
      now: () => 500_000,
      settleMs: () => 120_000,
      isEnabled: () => enabled,
    });
    const { autopilot } = setup({
      events: [ev],
      archiveSession,
      revalidateAutopilotCandidate: validator,
    });
    const tick = autopilot.runTick();
    await started.promise;
    // External settings.json edit: no PATCH, no abort signal.
    enabled = false;
    gate.resolve();
    const results = await tick;
    expect(archiveSession).not.toHaveBeenCalled();
    expect(results[0]?.status).toBe('skipped_stale');
  });

  it('backs off two persistently failing targets with increasing retry gaps while letting a healthy session run', async () => {
    let nowMs = 500_000;
    const events = ['s-a', 's-b', 's-c'].map((sessionId, i) =>
      mkEvent({
        id: `pf-${i}`,
        kind: 'pr_merged_cleanup',
        workspaceId: 'w1',
        sessionId,
        occurredAt: 100_000,
      }),
    );
    const archiveSession = vi.fn(async (_rt: unknown, sessionId: string) =>
      sessionId === 's-c'
        ? { ok: true as const }
        : { ok: false as const, reason: 'locked' },
    );
    const { autopilot } = setup({
      config: { enabled: true, intervalMs: 60_000, maxActionsPerTick: 1 },
      events,
      archiveSession,
      now: () => nowMs,
    });
    const failedTicks: Record<string, number[]> = {
      's-a': [],
      's-b': [],
    };
    let healthySucceeded = false;
    for (let tick = 0; tick < 20; tick++) {
      const results = await autopilot.runTick();
      for (const r of results) {
        if (r.sessionId === 's-c' && r.status === 'succeeded') {
          healthySucceeded = true;
        }
        if (r.status === 'failed' && failedTicks[r.sessionId]) {
          failedTicks[r.sessionId]!.push(tick);
        }
      }
      nowMs += 60_000;
    }
    expect(healthySucceeded).toBe(true);
    const gaps = (ticks: number[]) =>
      ticks.slice(1).map((t, idx) => t - ticks[idx]!);
    const aGaps = gaps(failedTicks['s-a']!);
    const bGaps = gaps(failedTicks['s-b']!);
    expect(aGaps.length).toBeGreaterThanOrEqual(3);
    expect(bGaps.length).toBeGreaterThanOrEqual(3);
    // Consecutive failures must strictly widen retry intervals (not constant 1-tick backoff).
    expect(aGaps[1]!).toBeGreaterThan(aGaps[0]!);
    expect(aGaps[2]!).toBeGreaterThan(aGaps[1]!);
    expect(bGaps[1]!).toBeGreaterThan(bGaps[0]!);
    expect(bGaps[2]!).toBeGreaterThan(bGaps[1]!);
  });

  it('reads getConfig once at entry and once post-inspect in createInboxAutopilotTargetValidator', async () => {
    const ev = mkEvent({
      id: 'cfg-read',
      kind: 'pr_merged_cleanup',
      workspaceId: 'w1',
      sessionId: 's-cfg',
      occurredAt: 100_000,
    });
    let enabled = true;
    const getConfig = vi.fn(() => ({ enabled, settleMs: 120_000 }));
    const inspect = vi.fn(async () =>
      mkEv({
        workspaceId: 'w1',
        sessionId: 's-cfg',
        hasWorktree: false,
        prs: [
          mkPr('cfg-read', {
            number: 42,
            url: gh(42),
            status: 'clear',
            signal: 'merged',
          }),
        ],
      }),
    );
    const validator = createInboxAutopilotTargetValidator({
      events: () => [ev],
      trustedWorkspaceIds: () => new Set(['w1']),
      inspect,
      now: () => 500_000,
      getConfig,
    });
    expect(
      await validator({
        workspaceId: 'w1',
        sessionId: 's-cfg',
        eventId: ev.id,
        eventVersion: ev.version,
      }),
    ).toBe(true);
    expect(getConfig).toHaveBeenCalledTimes(2);

    getConfig.mockClear();
    inspect.mockClear();
    enabled = false;
    expect(
      await validator({
        workspaceId: 'w1',
        sessionId: 's-cfg',
        eventId: ev.id,
        eventVersion: ev.version,
      }),
    ).toBe(false);
    expect(getConfig).toHaveBeenCalledTimes(1);
    expect(inspect).not.toHaveBeenCalled();
  });
});
