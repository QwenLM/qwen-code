/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeRuntimeStatus } from '@qwen-code/qwen-code-core/utils/runtimeStatus.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { clearRuntimeBaseCacheForTesting } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import {
  startWorktreeRetention,
  sweepWorktreeRetentionOnce,
} from './worktree-retention.js';
import {
  WorkspaceRetentionIdleGuard,
  computeIdleBackoffDelayMs,
} from './worktree-retention-idle-guard.js';
import {
  registerWorkspaceRetention,
  triggerWorktreeRetentionSweep,
} from './worktree-retention-scheduler.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

const readdirObserver = vi.hoisted(() => ({
  enabled: false,
  paths: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      if (readdirObserver.enabled) {
        readdirObserver.paths.push(path.resolve(String(args[0])));
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
  };
});

describe('worktree retention performance, idle backoff, and symlink resilience', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    clearRuntimeBaseCacheForTesting();
    readdirObserver.enabled = false;
    readdirObserver.paths = [];
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-retention-perf-')),
    );
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    readdirObserver.enabled = false;
    vi.restoreAllMocks();
    clearRuntimeBaseCacheForTesting();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('protects an active cross-project runtime while evicting over-limit siblings', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const projectsDir = path.join(
      target.runtime.sessionRuntimeBaseDir,
      'projects',
    );
    for (let i = 0; i < 20; i++) {
      fs.mkdirSync(path.join(projectsDir, `-tmp-unrelated-${i}`, 'chats'), {
        recursive: true,
      });
    }

    const sessions = [];
    for (let i = 0; i < 3; i++) {
      sessions.push(
        await makeRetainedSession(target, {
          slug: `wt-${i}`,
          activity: `2026-01-0${i + 1}T00:00:00.000Z`,
        }),
      );
    }

    // Protect the oldest session via an active `.runtime.json` living in an
    // unrelated project directory under the same runtime base.
    const liveSession = sessions[0]!;
    const foreignChats = path.join(projectsDir, '-tmp-foreign-live', 'chats');
    fs.mkdirSync(foreignChats, { recursive: true });
    await writeRuntimeStatus(
      path.join(foreignChats, `${liveSession.id}.runtime.json`),
      {
        sessionId: liveSession.id,
        pid: process.pid,
        workDir: liveSession.worktreePath,
      },
    );

    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
    );

    expect(report.issues).toEqual([]);
    // Oldest session is protected by its live cross-project runtime record;
    // newest session is kept by limit=1; only the middle session is evicted.
    expect(fs.existsSync(liveSession.worktreePath)).toBe(true);
    expect(fs.existsSync(sessions[2]!.worktreePath)).toBe(true);
    expect(report.removed).toEqual([sessions[1]!.id]);
  });

  it('scans projects/ strictly once per sweep across W worktrees and P external project dirs', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 10);
    const projectsDir = path.join(
      target.runtime.sessionRuntimeBaseDir,
      'projects',
    );
    for (let i = 0; i < 30; i++) {
      fs.mkdirSync(path.join(projectsDir, `-tmp-idle-${i}`, 'chats'), {
        recursive: true,
      });
    }
    for (let i = 0; i < 6; i++) {
      await makeRetainedSession(target, {
        slug: `idle-wt-${i}`,
        activity: `2026-01-0${i + 1}T00:00:00.000Z`,
      });
    }
    const registry = createWorkspaceRegistry([target.runtime]);
    readdirObserver.paths = [];
    readdirObserver.enabled = true;
    const idleReport = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
    );
    readdirObserver.enabled = false;

    expect(idleReport.removed).toEqual([]);
    const resolvedProjects = path.resolve(projectsDir);
    const projectDirReads = readdirObserver.paths.filter(
      (p) => p === resolvedProjects,
    );
    expect(projectDirReads).toHaveLength(1);
    const externalChatsReads = readdirObserver.paths.filter(
      (p) =>
        p.startsWith(resolvedProjects + path.sep) &&
        p.includes('-tmp-idle-') &&
        p.endsWith(`${path.sep}chats`),
    );
    expect(externalChatsReads).toHaveLength(30);
  });

  it('shares one SessionRuntimeBaseIndex across multiple workspaces in a single scheduler cycle', async () => {
    const w1 = makeRetentionRepo(root, 'primary');
    const w2 = makeRetentionRepo(root, 'secondary');
    // Point both workspaces at the same runtime base (matching production `~/.qwen`).
    const sharedRuntimeBase = w1.runtime.sessionRuntimeBaseDir;
    Object.assign(w2.runtime, {
      sessionRuntimeBaseDir: sharedRuntimeBase,
      env: {
        ...w2.runtime.env,
        effectiveEnv: {
          ...w2.runtime.env.effectiveEnv,
          QWEN_RUNTIME_DIR: sharedRuntimeBase,
        },
      },
    });
    w2.service = new SessionService(w2.repo, {
      runtimeBaseDir: sharedRuntimeBase,
    });

    configureRetention(w1, 10);
    configureRetention(w2, 10);
    const projectsDir = path.join(sharedRuntimeBase, 'projects');
    for (let i = 0; i < 20; i++) {
      fs.mkdirSync(path.join(projectsDir, `-tmp-shared-${i}`, 'chats'), {
        recursive: true,
      });
    }
    for (let i = 0; i < 3; i++) {
      await makeRetainedSession(w1, {
        slug: `w1-${i}`,
        activity: `2026-01-0${i + 1}T00:00:00.000Z`,
      });
      await makeRetainedSession(w2, {
        slug: `w2-${i}`,
        activity: `2026-01-0${i + 1}T00:00:00.000Z`,
      });
    }

    const registry = createWorkspaceRegistry([w1.runtime, w2.runtime]);
    readdirObserver.paths = [];
    readdirObserver.enabled = true;
    const c1 = startWorktreeRetention(
      w1.runtime,
      registry,
      coordinator,
      60_000,
    );
    const c2 = startWorktreeRetention(
      w2.runtime,
      registry,
      coordinator,
      60_000,
    );
    try {
      const resolvedProjects = path.resolve(projectsDir);
      await vi.waitFor(
        () => {
          expect(
            readdirObserver.paths.filter((p) => p === resolvedProjects).length,
          ).toBeGreaterThanOrEqual(1);
          expect(c1.activeWork).toBe(false);
          expect(c2.activeWork).toBe(false);
        },
        { timeout: 10_000, interval: 15 },
      );
      // Across both workspaces (6 total `.worktree.json` sidecars), the shared
      // runtime base's `projects/` directory is scanned strictly once in the cycle.
      expect(
        readdirObserver.paths.filter((p) => p === resolvedProjects),
      ).toHaveLength(1);
    } finally {
      readdirObserver.enabled = false;
      await Promise.all([c1.stop(), c2.stop()]);
    }
  });

  it('skips redundant full sweeps when directory fingerprint is unchanged and resumes immediately on change or manual trigger', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const first = await makeRetainedSession(target, {
      slug: 'idle-kept',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const chatsDir = path.resolve(path.dirname(first.sidecarPath));

    const registry = createWorkspaceRegistry([target.runtime]);
    const listSpy = vi.spyOn(registry, 'list');

    readdirObserver.paths = [];
    readdirObserver.enabled = true;
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      30,
    );
    try {
      // Wait for initial sweep to complete and several idle ticks to elapse.
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(5);
        },
        { timeout: 10_000, interval: 15 },
      );

      const chatsReadsDuringIdle = readdirObserver.paths.filter(
        (p) => p === chatsDir,
      ).length;
      const tickCount = listSpy.mock.calls.length;
      // Each unskipped sweep reads chatsDir twice (collectEligible +
      // buildWorktreeSidecarIndex). With idle backoff active, reads must be
      // strictly fewer than `tickCount * 2`.
      expect(chatsReadsDuringIdle).toBeGreaterThanOrEqual(2);
      expect(chatsReadsDuringIdle).toBeLessThan(tickCount * 2);

      // Manual trigger bypasses idle backoff and forces a full sweep.
      const readsBeforeTrigger = readdirObserver.paths.filter(
        (p) => p === chatsDir,
      ).length;
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
      await vi.waitFor(
        () => {
          const readsNow = readdirObserver.paths.filter(
            (p) => p === chatsDir,
          ).length;
          expect(readsNow).toBeGreaterThanOrEqual(readsBeforeTrigger + 2);
        },
        { timeout: 10_000, interval: 15 },
      );

      // Adding a second retained session changes the chats/ & worktrees/
      // fingerprint and triggers immediate eviction of the older session.
      const newer = await makeRetainedSession(target, {
        slug: 'new-trigger-evict',
        activity: '2026-01-05T00:00:00.000Z',
      });
      await vi.waitFor(
        () => {
          expect(fs.existsSync(first.worktreePath)).toBe(false);
          expect(fs.existsSync(newer.worktreePath)).toBe(true);
        },
        { timeout: 10_000, interval: 20 },
      );
    } finally {
      readdirObserver.enabled = false;
      await controller.stop();
    }
  });

  it('applies bounded exponential backoff and wakes immediately when a protected live bridge session closes', () => {
    expect(computeIdleBackoffDelayMs(30_000, 1)).toBe(60_000);
    expect(computeIdleBackoffDelayMs(30_000, 2)).toBe(120_000);
    expect(computeIdleBackoffDelayMs(30_000, 3)).toBe(240_000);
    expect(computeIdleBackoffDelayMs(30_000, 4)).toBe(300_000);
    expect(computeIdleBackoffDelayMs(30_000, 8)).toBe(300_000);
    expect(computeIdleBackoffDelayMs(40, 4)).toBe(400);

    let sessionLive = true;
    const holder = {
      runtime: {
        workspaceId: 'ws-live',
        workspaceCwd: '/tmp/ws-live',
        bridge: {
          hasSessionOrPendingRegistration: (id: string) =>
            id === 's-live' && sessionLive,
          getSessionSummary: () => {
            const error = new Error('not found');
            Object.assign(error, {
              name: 'SessionNotFoundError',
              code: 'session_not_found',
            });
            throw error;
          },
        },
      } as unknown as WorkspaceRuntime,
      repoTop: undefined,
      root: undefined,
      limit: 1,
    };

    const guard = new WorkspaceRetentionIdleGuard(30_000);
    guard.recordIdle('fp-1', ['s-live'], 's-live:1:0', 1_000);

    // Unchanged fingerprint and still within backoff -> skip.
    expect(guard.shouldSkip('fp-1', [holder], 31_000)).toBe(true);
    // Fingerprint changed -> do not skip.
    expect(guard.shouldSkip('fp-2', [holder], 31_000)).toBe(false);
    // Backoff expired -> forced rescan.
    expect(guard.shouldSkip('fp-1', [holder], 61_000)).toBe(false);
    // Live bridge session closed -> wake immediately without waiting for backoff.
    sessionLive = false;
    expect(guard.shouldSkip('fp-1', [holder], 31_000)).toBe(false);
  });

  it('skips a symlinked .jsonl entry without aborting sibling cleanup and throttles repeated stderr logs', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    // Name the symlink session so it sorts first lexicographically: previously
    // this threw "is not a regular file" on the first entry and blocked the
    // entire repository forever.
    const symlinkSession = await makeRetainedSession(target, {
      slug: 'sym-first',
      sessionId: '00000000-0000-4000-8000-000000000001',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const externalTarget = path.join(root, 'external-transcript.jsonl');
    fs.writeFileSync(
      externalTarget,
      fs.readFileSync(symlinkSession.transcriptPath),
    );
    fs.rmSync(symlinkSession.transcriptPath);
    fs.symlinkSync(externalTarget, symlinkSession.transcriptPath);

    const validOld = await makeRetainedSession(target, {
      slug: 'valid-old',
      sessionId: '11111111-1111-4000-8000-000000000002',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const validNew = await makeRetainedSession(target, {
      slug: 'valid-new',
      sessionId: '22222222-2222-4000-8000-000000000003',
      activity: '2026-01-03T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
    );

    expect(report.issues).toEqual([]);
    expect(
      report.skipped.some(
        (reason) =>
          reason.includes(symlinkSession.id) &&
          reason.includes('is not a regular file'),
      ),
    ).toBe(true);
    // Symlink session is preserved fail-closed; valid older sibling is evicted.
    expect(fs.existsSync(symlinkSession.worktreePath)).toBe(true);
    expect(fs.existsSync(validOld.worktreePath)).toBe(false);
    expect(fs.existsSync(validNew.worktreePath)).toBe(true);
    expect(report.removed).toEqual([validOld.id]);

    // Now verify scheduler stderr log throttling across repeated triggers and
    // reset after the symlink condition clears and later recurs.
    const preservedLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('worktree retention preserved state')) {
          preservedLines.push(text);
        }
        return true;
      });
    const listSpy = vi.spyOn(registry, 'list');
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      30,
    );
    try {
      await vi.waitFor(
        () => {
          expect(preservedLines).toHaveLength(1);
        },
        { timeout: 10_000, interval: 15 },
      );

      // Force multiple full rescans while the symlink still persists: stderr
      // must NOT spam duplicate lines.
      const listsBefore = listSpy.mock.calls.length;
      triggerWorktreeRetentionSweep(registry);
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsBefore + 1,
          );
          expect(controller.activeWork).toBe(false);
        },
        { timeout: 10_000, interval: 15 },
      );
      triggerWorktreeRetentionSweep(registry);
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsBefore + 2,
          );
          expect(controller.activeWork).toBe(false);
        },
        { timeout: 10_000, interval: 15 },
      );
      expect(preservedLines).toHaveLength(1);

      // Replace the symlink with a regular file -> condition clears.
      fs.rmSync(symlinkSession.transcriptPath);
      fs.writeFileSync(
        symlinkSession.transcriptPath,
        fs.readFileSync(externalTarget),
      );
      // Raise limit so replacing the symlink doesn't evict symlinkSession
      // before we test recurrence.
      configureRetention(target, 5);
      const listsBeforeClean = listSpy.mock.calls.length;
      triggerWorktreeRetentionSweep(registry);
      await vi.waitFor(
        () => {
          expect(listSpy.mock.calls.length).toBeGreaterThanOrEqual(
            listsBeforeClean + 1,
          );
          expect(controller.activeWork).toBe(false);
        },
        { timeout: 10_000, interval: 15 },
      );
      expect(preservedLines).toHaveLength(1);

      // Re-introduce the symlink -> throttling state reset on clean sweep, so
      // the warning is emitted once again.
      fs.rmSync(symlinkSession.transcriptPath);
      fs.symlinkSync(externalTarget, symlinkSession.transcriptPath);
      triggerWorktreeRetentionSweep(registry);
      await vi.waitFor(
        () => {
          expect(preservedLines).toHaveLength(2);
        },
        { timeout: 10_000, interval: 15 },
      );
    } finally {
      await controller.stop();
      stderrSpy.mockRestore();
    }
  });

  it('throttles repeated identical paused errors in the scheduler and re-logs when the reason changes', async () => {
    vi.useFakeTimers();
    const runtime = {
      workspaceId: 'ws-throttle',
      workspaceCwd: '/tmp/ws-throttle',
      sessionRuntimeBaseDir: '/tmp/ws-throttle',
      primary: true,
      trusted: true,
    } as unknown as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);
    const pausedLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('worktree retention paused')) {
          pausedLines.push(text);
        }
        return true;
      });

    let failureReason: string | undefined = 'disk read timeout';
    const runSweep = vi.fn(async () => {
      if (failureReason) {
        throw new Error(failureReason);
      }
      return { skipped: [], issues: [], prunedSnapshots: false };
    });

    const controller = registerWorkspaceRetention(
      registry,
      {
        runtime,
        coordinator,
        intervalMs: 100,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep,
      },
      {
        discoverScopes: vi.fn(async () => ({
          scopes: [{ runtime, repoTop: undefined, root: undefined, limit: 1 }],
          logSignature: 'throttle',
        })),
        snapshotPruneIntervalMs: 60_000,
      },
    );

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runSweep).toHaveBeenCalledTimes(1);
      expect(pausedLines).toHaveLength(1);

      // Three more ticks with the identical error -> throttled.
      await vi.advanceTimersByTimeAsync(300);
      expect(runSweep).toHaveBeenCalledTimes(4);
      expect(pausedLines).toHaveLength(1);

      // Different error reason -> emitted once.
      failureReason = 'permission denied';
      await vi.advanceTimersByTimeAsync(100);
      expect(pausedLines).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(100);
      expect(pausedLines).toHaveLength(2);

      // Recover cleanly, then fail again with the earlier reason -> emitted once.
      failureReason = undefined;
      await vi.advanceTimersByTimeAsync(100);
      expect(pausedLines).toHaveLength(2);
      failureReason = 'permission denied';
      await vi.advanceTimersByTimeAsync(100);
      expect(pausedLines).toHaveLength(3);
    } finally {
      await controller.stop();
      stderrSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('resets the idle guard when sweepWorktreeRetentionOnce rejects during scope loading', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'keep-single',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([target.runtime]);
    const guard = new WorkspaceRetentionIdleGuard(30_000);

    let sawIdleSkip = false;
    for (let attempt = 0; attempt < 4 && !sawIdleSkip; attempt++) {
      const result = await sweepWorktreeRetentionOnce(
        target.runtime,
        registry,
        coordinator,
        () => true,
        undefined,
        { idleGuard: guard },
      );
      expect(result.removed).toEqual([]);
      sawIdleSkip = result.idleSkipped === true;
    }
    expect(sawIdleSkip).toBe(true);

    configureRetention(target, 'raw');
    await expect(
      sweepWorktreeRetentionOnce(
        target.runtime,
        registry,
        coordinator,
        () => true,
        undefined,
        { idleGuard: guard },
      ),
    ).rejects.toThrow();

    configureRetention(target, 1);
    const projectsDir = path.resolve(
      path.join(target.runtime.sessionRuntimeBaseDir, 'projects'),
    );
    readdirObserver.paths = [];
    readdirObserver.enabled = true;
    const recovered = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
      () => true,
      undefined,
      { idleGuard: guard },
    );
    readdirObserver.enabled = false;
    expect(recovered.idleSkipped).toBeUndefined();
    expect(
      readdirObserver.paths.filter((p) => p === projectsDir).length,
    ).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
  });

  it('clears paused log throttling after an idle-skipped scheduler cycle', async () => {
    vi.useFakeTimers();
    const runtime = {
      workspaceId: 'ws-idle-pause',
      workspaceCwd: '/tmp/ws-idle-pause',
      sessionRuntimeBaseDir: '/tmp/ws-idle-pause',
      primary: true,
      trusted: true,
    } as unknown as WorkspaceRuntime;
    const registry = createWorkspaceRegistry([runtime]);
    const pausedLines: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk) => {
        const text = String(chunk);
        if (text.includes('worktree retention paused')) {
          pausedLines.push(text);
        }
        return true;
      });
    let cycle = 0;
    const runSweep = vi.fn(async () => {
      cycle++;
      if (cycle === 2) {
        return {
          skipped: [],
          issues: [],
          prunedSnapshots: false,
          idleSkipped: true,
        };
      }
      throw new Error('scope load failed');
    });

    const controller = registerWorkspaceRetention(
      registry,
      {
        runtime,
        coordinator,
        intervalMs: 100,
        failureBackoff: new Map(),
        stopped: false,
        activePromise: undefined,
        lastSnapshotPruneAt: 0,
        isEnabled: () => true,
        runSweep,
      },
      {
        discoverScopes: vi.fn(async () => ({
          scopes: [{ runtime, repoTop: undefined, root: undefined, limit: 1 }],
          logSignature: 'idle-pause',
        })),
        snapshotPruneIntervalMs: 60_000,
      },
    );

    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(runSweep).toHaveBeenCalledTimes(1);
      expect(pausedLines).toHaveLength(1);

      // Idle-skipped cycle clears the paused reason throttle.
      await vi.advanceTimersByTimeAsync(100);
      expect(runSweep).toHaveBeenCalledTimes(2);
      expect(pausedLines).toHaveLength(1);

      // The same rejection after an idle-skipped cycle logs again once.
      await vi.advanceTimersByTimeAsync(100);
      expect(runSweep).toHaveBeenCalledTimes(3);
      expect(pausedLines).toHaveLength(2);
    } finally {
      await controller.stop();
      stderrSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('skips an entry with an invalid persisted prompt timestamp without aborting sibling cleanup', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const invalid = await makeRetainedSession(target, {
      slug: 'invalid-timestamp',
      sessionId: '00000000-0000-4000-8000-000000000021',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const validOld = await makeRetainedSession(target, {
      slug: 'valid-older',
      sessionId: '00000000-0000-4000-8000-000000000022',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const validNew = await makeRetainedSession(target, {
      slug: 'valid-newer',
      sessionId: '00000000-0000-4000-8000-000000000023',
      activity: '2026-01-03T00:00:00.000Z',
    });
    await target.service.setLastUserPromptAt(invalid.id, 'not-a-date');

    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await sweepWorktreeRetentionOnce(
      target.runtime,
      registry,
      coordinator,
    );

    expect(report.issues).toEqual([]);
    expect(
      report.skipped.some(
        (reason) =>
          reason.includes(invalid.id) &&
          reason.includes('invalid persisted session timestamp'),
      ),
    ).toBe(true);
    expect(fs.existsSync(invalid.worktreePath)).toBe(true);
    expect(fs.existsSync(validOld.worktreePath)).toBe(false);
    expect(fs.existsSync(validNew.worktreePath)).toBe(true);
    expect(report.removed).toEqual([validOld.id]);
  });
});
