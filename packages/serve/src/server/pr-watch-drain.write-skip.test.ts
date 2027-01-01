/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PathMutexRegistry } from '../fs/path-mutex-registry.js';
import type { SessionPrBindingSummary } from '../routes/session-pr-bindings.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import {
  PR_WATCH_LAST_BOUND_REFRESH_MS,
  PR_WATCH_UNBOUND_AGE_MS,
  createPrWatchDrainState,
  runPrWatchDrainTick,
  type PrWatchDrainDeps,
  type PrWatchDrainState,
} from './pr-watch-drain.js';
import * as prWatchStore from './pr-watch-store.js';
import {
  PR_WATCH_DELIVERED_CAP,
  readPrWatchState,
  writePrWatchState,
  type PrWatchIdentity,
  type PrWatchState,
} from './pr-watch-store.js';

const identity: PrWatchIdentity = {
  host: 'github.com',
  repo: 'owner/repo',
  number: 42,
};
const T0 = '2026-12-14T00:00:00.000Z';

function bindingRow(
  sessionId = 's1',
  role?: 'review' | 'verify' | 'fix',
): SessionPrBindingSummary {
  return {
    sessionId,
    workspaceCwd: '/ws',
    updatedAt: T0,
    prs: [
      {
        number: 42,
        url: 'https://github.com/owner/repo/pull/42',
        ...(role !== undefined ? { role } : {}),
      },
    ],
  };
}

function makeRuntime(): WorkspaceRuntime {
  return {
    workspaceId: '/ws',
    workspaceCwd: '/ws',
  } as unknown as WorkspaceRuntime;
}

describe('runPrWatchDrainTick no-op write skipping', () => {
  it('keeps the lastBoundAt refresh window far below the unbound age-out horizon', () => {
    expect(PR_WATCH_LAST_BOUND_REFRESH_MS).toBeLessThan(
      PR_WATCH_UNBOUND_AGE_MS / 4,
    );
  });

  let dir: string;
  let state: PrWatchDrainState;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'qwen-pr-drain-skip-'));
    state = createPrWatchDrainState();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  function makeDeps(
    overrides: Partial<PrWatchDrainDeps> = {},
  ): PrWatchDrainDeps {
    const rt = makeRuntime();
    return {
      watchDir: dir,
      locks: new PathMutexRegistry(),
      scanBindings: async () => ({
        bindings: [bindingRow()],
        partial: false,
      }),
      resolveRuntime: () => rt,
      isSessionLive: () => true,
      wakeSession: async () => ({ kind: 'unavailable' }),
      admitPrompt: vi.fn(async () => ({ deduplicated: false })),
      readPushedHeads: async () => undefined,
      now: () => Date.parse(T0) + 60_000,
      log: vi.fn(),
      ...overrides,
    };
  }

  it('skips writePrWatchState when pending is empty and lastBoundAt is inside the refresh window', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'merged',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    const result = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        now: () => Date.parse(T0) + PR_WATCH_LAST_BOUND_REFRESH_MS - 1,
      }),
      state,
    );

    expect(result).toEqual({
      claimed: true,
      delivered: 0,
      dropped: 0,
      deleted: 0,
    });
    expect(writeSpy).not.toHaveBeenCalled();
    const stored = await readPrWatchState(dir, identity);
    expect(stored.kind === 'state' && stored.state.lastBoundAt).toBe(T0);
  });

  it('writes to stamp missing lastBoundAt and to refresh once the window elapses or clocks skew far backward', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    // Missing lastBoundAt: must write once.
    const tFirst = Date.parse(T0) + 60_000;
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => tFirst }),
      state,
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const afterFirst = await readPrWatchState(dir, identity);
    expect(afterFirst.kind === 'state' && afterFirst.state.lastBoundAt).toBe(
      new Date(tFirst).toISOString(),
    );

    // Small backward NTP adjustment (< 6h): must not write.
    writeSpy.mockClear();
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => tFirst - 5 * 60_000 }),
      state,
    );
    expect(writeSpy).not.toHaveBeenCalled();

    // Window elapsed (>= 6h): must refresh lastBoundAt.
    const tRefresh = tFirst + PR_WATCH_LAST_BOUND_REFRESH_MS;
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => tRefresh }),
      state,
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const afterRefresh = await readPrWatchState(dir, identity);
    expect(
      afterRefresh.kind === 'state' && afterRefresh.state.lastBoundAt,
    ).toBe(new Date(tRefresh).toISOString());

    // Large backward clock jump (>= 6h behind persisted future lastBoundAt): self-heals.
    writeSpy.mockClear();
    const tHealed = tRefresh - PR_WATCH_LAST_BOUND_REFRESH_MS;
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => tHealed }),
      state,
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const afterHeal = await readPrWatchState(dir, identity);
    expect(afterHeal.kind === 'state' && afterHeal.state.lastBoundAt).toBe(
      new Date(tHealed).toISOString(),
    );
  });

  it('skips writes on a partial scan with no binder when pending is empty and not aged out', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    const result = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        scanBindings: async () => ({ bindings: [], partial: true }),
        now: () => Date.parse(T0) + 12 * 60 * 60 * 1000,
      }),
      state,
    );

    expect(result.deleted).toBe(0);
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('normalizes an explicit empty pending array once, then skips subsequent ticks', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'passing',
      pending: [],
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => Date.parse(T0) + 60_000 }),
      state,
    );
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const afterNormalize = await readPrWatchState(dir, identity);
    expect(
      afterNormalize.kind === 'state' && afterNormalize.state.pending,
    ).toBe(undefined);

    writeSpy.mockClear();
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ now: () => Date.parse(T0) + 120_000 }),
      state,
    );
    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('skips writes when pending cannot make progress (wakeDormant off) and lastBoundAt is fresh', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'failing',
      pending: [
        {
          type: 'ci_failure',
          key: 'pr-state:owner/repo#42:ci_failure:aaa',
          summary: 'CI failing',
          detectedAt: T0,
        },
      ],
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        isSessionLive: () => false,
        wakeDormant: false,
        now: () => Date.parse(T0) + 60_000,
      }),
      state,
    );

    expect(writeSpy).not.toHaveBeenCalled();
  });

  it('writes immediately when a sibling role group advances served even with zero deliveries', async () => {
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'failing',
      pending: [
        {
          type: 'ci_failure',
          key: 'pr-state:owner/repo#42:ci_failure:aaa',
          summary: 'CI failing',
          detectedAt: T0,
        },
      ],
    });
    const writeSpy = vi.spyOn(prWatchStore, 'writePrWatchState');

    // Only a dormant fix binder exists on a complete scan; the earlier review
    // group has no binder and is marked served, while fix waits (wakeDormant: false).
    const result = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        scanBindings: async () => ({
          bindings: [bindingRow('fixer', 'fix')],
          partial: false,
        }),
        actionsForEvent: () =>
          new Map([
            ['review:ci_failure', 'review'],
            ['fix:ci_failure', 'fix'],
          ]),
        isSessionLive: () => false,
        wakeDormant: false,
        now: () => Date.parse(T0) + 60_000,
      }),
      state,
    );

    expect(result.delivered).toBe(0);
    expect(writeSpy).toHaveBeenCalledTimes(1);
    const stored = await readPrWatchState(dir, identity);
    expect(
      stored.kind === 'state' && stored.state.pending?.[0]?.served,
    ).toEqual(['review']);
  });

  it('writes immediately on a write-only retry even when the delivered ring is already at capacity', async () => {
    const fullRing = Array.from(
      { length: PR_WATCH_DELIVERED_CAP },
      (_, i) => `old-key-${i}`,
    );
    const key = 'pr-state:owner/repo#42:ci_failure:cap';
    const initial: PrWatchState = {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'failing',
      delivered: fullRing,
      pending: [
        {
          type: 'ci_failure',
          key,
          summary: 'CI failing',
          detectedAt: T0,
        },
      ],
    };
    await writePrWatchState(dir, identity, initial);
    const admitPrompt = vi.fn(async () => ({ deduplicated: false }));

    const failSpy = vi
      .spyOn(prWatchStore, 'writePrWatchState')
      .mockRejectedValueOnce(new Error('disk full'));
    await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ admitPrompt, now: () => Date.parse(T0) + 60_000 }),
      state,
    );
    expect(admitPrompt).toHaveBeenCalledTimes(1);
    expect(state.inFlight.get(key)?.admitted).toBe(true);
    failSpy.mockRestore();

    // Retry: delivered stays length 64 (oldest evicted), delivered count is 0,
    // lastBoundAt is still within 6h — must still persist the new delivered key.
    const retrySpy = vi.spyOn(prWatchStore, 'writePrWatchState');
    const retry = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({ admitPrompt, now: () => Date.parse(T0) + 120_000 }),
      state,
    );
    expect(retry.delivered).toBe(0);
    expect(admitPrompt).toHaveBeenCalledTimes(1);
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(state.inFlight.has(key)).toBe(false);
    const stored = await readPrWatchState(dir, identity);
    expect(stored.kind).toBe('state');
    if (stored.kind === 'state') {
      expect(stored.state.pending).toBeUndefined();
      expect(stored.state.delivered).toHaveLength(PR_WATCH_DELIVERED_CAP);
      expect(stored.state.delivered).toContain(key);
    }
  });

  it('keeps an unclassified central entry on a partial scan with a binder, then drops it once the scan is complete', async () => {
    const key = 'pr-state:owner/repo#42:ci_failure:partial';
    await writePrWatchState(dir, identity, {
      pr: identity,
      observedAt: T0,
      lastBoundAt: T0,
      state: 'open',
      headSha: 'a'.repeat(40),
      checks: 'failing',
      pending: [
        {
          type: 'ci_failure',
          key,
          summary: 'CI failing',
          detectedAt: T0,
        },
      ],
    });
    const centralDriver = {
      isEnabled: () => true,
      handlePrWatchState: vi.fn(async () => ({
        handledPendingKeys: new Set<string>(),
        deferredPendingKeys: new Set<string>(),
        suppressedPendingKeys: new Set<string>(),
      })),
    };

    // Partial scan with a binder present: the driver ran but left the entry
    // unclassified. The partial flag must keep the entry persisted.
    const partialResult = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        scanBindings: async () => ({
          bindings: [bindingRow('fixer', 'fix')],
          partial: true,
        }),
        autofixCentralDriver: centralDriver,
        now: () => Date.parse(T0) + 60_000,
      }),
      state,
    );
    expect(partialResult.dropped).toBe(0);
    const afterPartial = await readPrWatchState(dir, identity);
    expect(
      afterPartial.kind === 'state' &&
        (afterPartial.state.pending?.some((e) => e.key === key) ?? false),
    ).toBe(true);
    expect(centralDriver.handlePrWatchState).toHaveBeenCalledTimes(1);

    // Complete scan with the same binder and still-unclassified entry drops.
    const completeResult = await runPrWatchDrainTick(
      [makeRuntime()],
      makeDeps({
        scanBindings: async () => ({
          bindings: [bindingRow('fixer', 'fix')],
          partial: false,
        }),
        autofixCentralDriver: centralDriver,
        now: () => Date.parse(T0) + 120_000,
      }),
      state,
    );
    expect(completeResult.dropped).toBe(1);
    const afterComplete = await readPrWatchState(dir, identity);
    expect(
      afterComplete.kind === 'state' &&
        (afterComplete.state.pending?.some((e) => e.key === key) ?? false),
    ).toBe(false);
  });
});
