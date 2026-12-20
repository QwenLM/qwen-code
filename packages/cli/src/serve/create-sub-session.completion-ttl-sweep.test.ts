/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionArchivingError } from '@qwen-code/acp-bridge/bridgeErrors';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

/* Siblings: create-sub-session.completion-ttl-discovery.test.ts */
/** Captures the launcher's operator-facing stderr output. */
const { stderrLines, updateSessionOrganization } = vi.hoisted(() => ({
  stderrLines: [] as string[],
  updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({ updateSessionOrganization }),
}));

const { createSubSessionLauncher, MAX_TRACKED_SPAWNED_SESSIONS } = await import(
  './create-sub-session.js'
);

import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';

describe('sub-session completion TTL: sweep and removal', () => {
  // The launcher's fixed sweep cadence; TTL tests advance in its steps.
  const SWEEP_MS = 5 * 60_000;
  const TTL_MS = 60_000;
  const OLD = '2026-01-01T00:00:00.000Z';
  // Real setImmediate, captured before fake timers: fake-timer advances
  // flush microtasks only, while the sweep chain may wait on real fs I/O
  // (the disk discovery), which needs real event-loop turns.
  const realSetImmediate = globalThis.setImmediate;
  const drainRealEvents = (check: () => boolean, maxTurns = 5000) => {
    let turns = 0;
    return new Promise<void>((resolve) => {
      const step = (): void => {
        if (check() || turns >= maxTurns) {
          resolve();
          return;
        }
        turns++;
        realSetImmediate(step);
      };
      step();
    });
  };

  // A sweep started by a fake-time advance may be suspended on real fs
  // I/O (the discovery and re-validation chains); advanceTimersByTime
  // Async flushes microtasks only, so settle the real loop before the
  // assertions to make the sweep deterministic.
  const settleSweep = (): Promise<void> => drainRealEvents(() => false);
  let liveSummaries: Map<
    string,
    {
      createdAt?: string;
      updatedAt?: string;
      hasActivePrompt?: boolean;
      hasRunningBackgroundTasks?: boolean;
      activeWorkState?: string;
      /** Attached clients (the production summary always reports at least
       * the launcher's own registration, 1). */
      clientCount?: number;
    } | null
  >;
  let ws: string;
  let runtimeBaseDir: string;
  const createdDirs: string[] = [];

  const mkDir = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-session-ttl-'));
    createdDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    stderrLines.length = 0;
    liveSummaries = new Map();
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
    });
    ws = mkDir();
    runtimeBaseDir = mkDir();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await settleSweep();
    for (const dir of createdDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTtlBridge = (opts?: Parameters<typeof makeFakeBridge>[0]) =>
    makeFakeBridge({
      events: (promptId) => [chunk('done'), turnComplete(promptId)],
      liveSessionSummaries: liveSummaries,
      ...opts,
    });

  it('keeps completed sub-sessions forever when the TTL is 0', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: 0,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Ten "days" of sweeps — none are even started when the TTL is 0
      // (no sweeper is installed at all).
      await vi.advanceTimersByTimeAsync(10 * 24 * 60 * 60_000);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('never removes a sub-session with an active prompt', async () => {
    const fake = makeTtlBridge();
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: true,
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Well past the TTL, but the turn is still running.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('never removes a sub-session with running background tasks', async () => {
    const fake = makeTtlBridge();
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
      hasRunningBackgroundTasks: true,
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // The turn completed, but background work is still in flight.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('never removes a sub-session with an active work state', async () => {
    const fake = makeTtlBridge();
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: false,
      activeWorkState: 'active',
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('defers a due removal while the session lifecycle lane is held, then removes it', async () => {
    const fake = makeTtlBridge();
    const coordinator = new SessionArchiveCoordinator();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
      getArchiveCoordinator: () => coordinator,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // A prompt admission (shared lane) is in flight when the clock falls
      // due: the removal must not race it.
      let releaseLease!: () => void;
      const lease = coordinator.runSharedMany(
        ['sub-1'],
        () =>
          new Promise<void>((resolve) => {
            releaseLease = resolve;
          }),
      );
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // The lane is free again: the still-armed clock removes it.
      releaseLease();
      await lease;
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('closes and removes under the exclusive lane, so a revival cannot be admitted mid-removal', async () => {
    const fake = makeTtlBridge();
    const coordinator = new SessionArchiveCoordinator();
    const admissionErrors: unknown[] = [];
    const tryAdmit = async (): Promise<void> => {
      try {
        await coordinator.runSharedMany(['sub-1'], async () => undefined);
        admissionErrors.push('admitted');
      } catch (error) {
        admissionErrors.push(error);
      }
    };
    const close = fake.bridge.closeSession.bind(fake.bridge);
    fake.bridge.closeSession = async (
      ...args: Parameters<typeof close>
    ): Promise<void> => {
      await tryAdmit();
      return close(...args);
    };
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockImplementation(async () => {
        await tryAdmit();
        return true;
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
      getArchiveCoordinator: () => coordinator,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      // Both the close and the transcript removal ran while the lane was
      // exclusively held: a send_message admission there is refused.
      expect(admissionErrors).toHaveLength(2);
      for (const error of admissionErrors) {
        expect(error).toBeInstanceOf(SessionArchivingError);
      }
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('re-checks eligibility under the lane: a prompt admitted after the sweep check keeps the session', async () => {
    const fake = makeTtlBridge();
    class RevivingCoordinator extends SessionArchiveCoordinator {
      override async runExclusiveMany<T>(
        sessionIds: string[],
        fn: () => Promise<T>,
      ): Promise<T> {
        // A revival lands after the sweep read the entry as work-free and
        // before the removal holds the lane.
        liveSummaries.set('sub-1', {
          createdAt: OLD,
          updatedAt: OLD,
          hasActivePrompt: true,
        });
        return super.runExclusiveMany(sessionIds, fn);
      }
    }
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
      getArchiveCoordinator: () => new RevivingCoordinator(),
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('retains a session revived during the final transcript check', async () => {
    const fake = makeTtlBridge();
    const remove = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const original = SessionService.prototype.getSessionTranscriptPath;
    const summary = fake.bridge.getSessionSummary('sub-1');
    const revived = vi.spyOn(fake.bridge, 'getSessionSummary');
    let reopened = false;
    const read = vi
      .spyOn(SessionService.prototype, 'getSessionTranscriptPath')
      .mockImplementation(function (this: SessionService, id) {
        if (id === 'sub-1' && fake.closes.includes(id)) {
          reopened = true;
          revived.mockReturnValue({ ...summary, hasActivePrompt: true });
        }
        return original.call(this, id);
      });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });
    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(reopened).toBe(true);
      expect(remove).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      read.mockRestore();
      revived.mockRestore();
      remove.mockRestore();
    }
  });

  it('restarts the TTL from the latest activity when the sub-session is revived', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // A prompt after completion wrote fresh activity — visible to the
      // first sweep as the entry's updated timestamp.
      liveSummaries.set('sub-1', {
        createdAt: OLD,
        updatedAt: new Date(Date.now() + SWEEP_MS).toISOString(),
        hasActivePrompt: false,
      });
      // Sweep 1: the clock restarts from the revival — nothing due yet.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // One full TTL after the revival, the next sweep removes.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('starts the TTL when an unobserved sub-session is idle-reaped', async () => {
    const fake = makeTtlBridge({
      events: () => [chunk('long')],
      blockAfterEvents: true, // the turn runs past the observer's ceiling
    });
    liveSummaries.set('sub-1', {
      createdAt: OLD,
      updatedAt: OLD,
      hasActivePrompt: true,
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
      firstTurnTimeoutMs: 200,
    });

    try {
      const promise = launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // The observer gives up at the wall-clock ceiling; the turn is not
      // terminal-marked, so nothing is due while the entry is live.
      await vi.advanceTimersByTimeAsync(200);
      await settleSweep();
      const res = await promise;
      expect(res.stopReason).toBe('timeout');
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      // The idle reaper closed the work-free session. The launcher now knows
      // the turn is over and starts the clock from that moment.
      liveSummaries.set('sub-1', null);
      await vi.advanceTimersByTimeAsync(SWEEP_MS); // // clock armed, not due
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(SWEEP_MS); // // one TTL after arming
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps the transcript of a sub-session whose turn errored', async () => {
    const fake = makeTtlBridge({
      events: (pid) => [chunk('partial'), turnError(pid, 'model exploded')],
    });
    liveSummaries.set('sub-1', null); // the reaper closes the work-free entry
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      expect(res.stopReason).toBe('error');
      // Diagnostic transcripts are kept: several sweeps past the TTL.
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 3);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps the transcript of a cancelled sub-session', async () => {
    const fake = makeTtlBridge({
      events: (pid) => [chunk('partial'), turnComplete(pid, 'cancelled')],
    });
    liveSummaries.set('sub-1', null);
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      expect(res.stopReason).toBe('cancelled');
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 3);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('still removes a sub-session whose stream ended incomplete after the reaper closed it', async () => {
    const fake = makeTtlBridge({
      events: () => [chunk('partial')],
      blockAfterEvents: false, // the stream ends on its own — 'incomplete'
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      expect(res.stopReason).toBe('incomplete');
      // Not a clean completion, but not diagnostic either: the observer
      // simply stopped seeing the turn. While the entry is live, nothing is
      // due; the reaper closing it is what makes it terminal.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      liveSummaries.set('sub-1', null);
      await vi.advanceTimersByTimeAsync(SWEEP_MS); // // clock armed, not due
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(SWEEP_MS); // // one TTL after arming
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('retries a removal whose close failed, and stays armed meanwhile', async () => {
    const closeSessionState: { fail?: 'sync' | 'async' } = {
      fail: 'async',
    };
    const fake = makeTtlBridge({ closeSessionState });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Sweep 1: the close fails — nothing may be removed, marked, or logged.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).not.toHaveBeenCalled();
      expect(fake.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
      expect(stderrLines.join('\n')).not.toContain(
        'removed completed sub-session',
      );
      // The bridge recovers — the next sweep retries and lands.
      closeSessionState.fail = undefined;
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      expect(fake.bridge.markSessionCatalogChanged).toHaveBeenCalledTimes(1);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('marks nothing and logs nothing when the transcript removal reports false, and stays terminal', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(false);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledTimes(1);
      expect(fake.bridge.markSessionCatalogChanged).not.toHaveBeenCalled();
      expect(stderrLines.join('\n')).not.toContain(
        'removed completed sub-session',
      );
      // Terminal anyway: the next sweep does not re-close or re-remove.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledTimes(1);
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('skips a candidate on a transient summary error and removes it later', async () => {
    const summaryErrors = new Map<string, string>();
    const fake = makeTtlBridge({ summaryErrors });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Arm the one-shot failure only after the launch's own summary reads
      // (delivery-metadata capture reads the summary too), so the sweep is
      // the first read to hit it.
      summaryErrors.set('sub-1', 'bridge hiccup');
      // Sweep 1: the summary read fails — the candidate is skipped, not
      // removed (and the failure is not treated as "session gone").
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
      // Sweep 2: the bridge recovered — the removal lands.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('serializes overlapping sweeps so each due session is removed exactly once', async () => {
    const fake = makeTtlBridge({ closeSessionHangsOn: ['sub-1'] });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'one',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      await launcher.launch({
        prompt: 'two',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
      // Both are due; sub-1's close hangs, holding the sweep in flight.
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      // A second interval tick while the sweep is in flight must not start
      // a second sweep (which would double-close sub-1).
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      // The closes tore the entries down; release the hang and the in-flight
      // sweep finishes sub-1, then proceeds to sub-2.
      liveSummaries.set('sub-1', null);
      liveSummaries.set('sub-2', null);
      fake.releaseCloseHang();
      await vi.advanceTimersByTimeAsync(0);
      await settleSweep();
      expect(fake.closes.sort()).toEqual(['sub-1', 'sub-2']);
      expect(removeSession).toHaveBeenCalledTimes(2);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      expect(removeSession).toHaveBeenCalledWith('sub-2');
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('removes a completed sent sub-session after the drain observes the turn end', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'c1',
      });
      expect(res.sessionId).toBe('sub-1');
      // The background drain observes the turn end (sent-mode success path),
      // then the clock expires on the first sweep.
      await vi.advanceTimersByTimeAsync(0);
      await settleSweep();
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await settleSweep();
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledWith('sub-1');
      expect(stderrLines.join('\n')).toContain(
        'removed completed sub-session sub-1 from the roster',
      );
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('keeps the transcript of a sent sub-session whose dispatch failed', async () => {
    const fake = makeTtlBridge({
      sendPromptRejects: 'dispatch failed',
      events: () => [],
      blockAfterEvents: true, // the drain observes the rejection, not a turn
    });
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      const res = await launcher.launch({
        prompt: 'x',
        completion: 'sent',
        callerSessionId: 'c1',
      });
      expect(res.sessionId).toBe('sub-1');
      // The background drain observes the dispatch failure: the turn is over
      // and failed — its diagnostic transcript is kept, never a removal
      // candidate (even after the live entry is reaped).
      await vi.advanceTimersByTimeAsync(0);
      await settleSweep();
      liveSummaries.set('sub-1', null);
      await vi.advanceTimersByTimeAsync(SWEEP_MS * 3);
      await settleSweep();
      expect(fake.closes).toEqual([]);
      expect(removeSession).not.toHaveBeenCalled();
    } finally {
      await launcher.stop();
      removeSession.mockRestore();
    }
  });

  it('removes a completed sub-session whose roster id the FIFO cap evicted', async () => {
    // Exercise the real cap without scheduling 1,025 unrelated result writes.
    const { createSubSessionCompletionTtl } = await import(
      './sub-session-completion-ttl.js'
    );
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const stopAc = new AbortController();
    const ttl = createSubSessionCompletionTtl({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
      maxTrackedSpawnedSessions: MAX_TRACKED_SPAWNED_SESSIONS,
      stopAc,
    });
    try {
      ttl.start();
      ttl.noteSpawned('sub-1');
      ttl.recordTurnOutcome('sub-1', 'end_turn', true);
      liveSummaries.set('sub-1', null);
      for (let i = 0; i < MAX_TRACKED_SPAWNED_SESSIONS; i++) {
        const id = 'other-' + i;
        ttl.noteSpawned(id);
        liveSummaries.set(id, {
          createdAt: OLD,
          updatedAt: OLD,
          hasActivePrompt: true,
        });
      }
      await vi.advanceTimersByTimeAsync(SWEEP_MS);
      await drainRealEvents(() => ttl.wasRemoved('sub-1'));
      expect(ttl.wasRemoved('sub-1')).toBe(true);
      expect(fake.closes).toEqual(['sub-1']);
      expect(removeSession).toHaveBeenCalledExactlyOnceWith('sub-1');
    } finally {
      stopAc.abort();
      ttl.stop();
      removeSession.mockRestore();
    }
  });

  it('stop() clears the TTL sweeper (no removal after shutdown)', async () => {
    const fake = makeTtlBridge();
    const removeSession = vi
      .spyOn(SessionService.prototype, 'removeSession')
      .mockResolvedValue(true);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: ws,
      runtimeBaseDir,
      completionTtlMs: TTL_MS,
    });

    try {
      await launcher.launch({
        prompt: 'x',
        completion: 'first-turn',
        callerSessionId: 'c1',
      });
    } finally {
      await launcher.stop();
    }
    await vi.advanceTimersByTimeAsync(SWEEP_MS * 2);
    await settleSweep();
    expect(fake.closes).toEqual([]);
    expect(removeSession).not.toHaveBeenCalled();
    removeSession.mockRestore();
  });
});
