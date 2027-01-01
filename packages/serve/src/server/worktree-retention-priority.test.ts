/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getCronFilePath,
  type DurableCronTask,
} from '@qwen-code/qwen-code-core/services/cronTasksFile.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import * as gitWorktreeService from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import * as sessionPrService from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import {
  archiveDaemonSessions,
  SessionArchiveCoordinator,
  unarchiveDaemonSessions,
} from './session-archive.js';
import { restoreWorktreeFromSessionSnapshot } from './session-worktree-restore.js';
import {
  startWorktreeRetention,
  sweepWorktreeRetentionOnce,
} from './worktree-retention.js';
import { triggerWorktreeRetentionSweep } from './worktree-retention-scheduler.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

function prPathForSession(sidecarPath: string, sessionId: string): string {
  return path.join(path.dirname(sidecarPath), `${sessionId}.pr.json`);
}

async function writeScheduledTaskFile(
  target: RetentionTestRuntime,
  tasks: readonly DurableCronTask[],
): Promise<void> {
  await runWithWorkspaceRuntimeStorage(target.runtime, () => {
    const filePath = getCronFilePath(target.repo);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(tasks));
  });
}

function persistentTask(sessionId: string): DurableCronTask {
  return {
    id: `retention-priority-${sessionId}`,
    cron: '0 0 * * *',
    prompt: 'priority fixture; do not execute',
    recurring: true,
    createdAt: 0,
    lastFiredAt: null,
    enabled: true,
    sessionMode: 'persistent',
    sessionId,
  };
}

describe('worktree retention archive decoupling and PR priority ordering', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-retention-priority-')),
    );
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function sweep(target: RetentionTestRuntime) {
    const registry = createWorkspaceRegistry([target.runtime]);
    return runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
  }

  it('evicts archived worktrees without consuming active maxRetained slots even when archived is newest', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 2);

    const activeOld = await makeRetainedSession(target, {
      slug: 'active-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeMid = await makeRetainedSession(target, {
      slug: 'active-mid',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const archivedNewest = await makeRetainedSession(target, {
      slug: 'archived-newest',
      dirty: true,
      archiveState: 'archived',
      activity: '2026-01-10T00:00:00.000Z',
    });

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([archivedNewest.id]);
    expect(fs.existsSync(activeOld.worktreePath)).toBe(true);
    expect(fs.existsSync(activeMid.worktreePath)).toBe(true);
    expect(fs.existsSync(archivedNewest.worktreePath)).toBe(false);

    const read = await readWorktreeSessionStrict(archivedNewest.sidecarPath);
    expect(read.state).toBe('valid');
    if (read.state === 'valid') {
      expect(read.session.worktreeRemoved?.archiveKey).toBeDefined();
      const snapshotPath = path.join(
        path.dirname(archivedNewest.sidecarPath),
        read.session.worktreeRemoved!.archiveKey,
      );
      expect(fs.existsSync(snapshotPath)).toBe(true);
    }
  });

  it('evicts archived worktrees even when total sessions are well below maxRetained and orders archived before excess active', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const archivedOld = await makeRetainedSession(target, {
      slug: 'archived-old',
      archiveState: 'archived',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const archivedNew = await makeRetainedSession(target, {
      slug: 'archived-new',
      archiveState: 'archived',
      activity: '2026-01-09T00:00:00.000Z',
    });
    const activeOld = await makeRetainedSession(target, {
      slug: 'active-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeNew = await makeRetainedSession(target, {
      slug: 'active-new',
      activity: '2026-01-05T00:00:00.000Z',
    });

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([
      archivedOld.id,
      archivedNew.id,
      activeOld.id,
    ]);
    expect(fs.existsSync(activeNew.worktreePath)).toBe(true);
  });

  it('keeps archived worktrees untouched when maxRetained is 0', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);

    const archived = await makeRetainedSession(target, {
      slug: 'archived-disabled',
      archiveState: 'archived',
      activity: '2026-01-01T00:00:00.000Z',
    });

    const report = await sweep(target);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(archived.worktreePath)).toBe(true);
  });

  it('still protects pinned and cron-bound archived worktrees', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 5);

    const pinnedArchived = await makeRetainedSession(target, {
      slug: 'archived-pinned',
      archiveState: 'archived',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const cronArchived = await makeRetainedSession(target, {
      slug: 'archived-cron',
      archiveState: 'archived',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const plainArchived = await makeRetainedSession(target, {
      slug: 'archived-plain',
      archiveState: 'archived',
      activity: '2026-01-03T00:00:00.000Z',
    });

    await runWithWorkspaceRuntimeStorage(target.runtime, async () => {
      await new SessionOrganizationService(
        target.repo,
      ).updateSessionOrganization(pinnedArchived.id, { isPinned: true });
    });
    await writeScheduledTaskFile(target, [persistentTask(cronArchived.id)]);

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([plainArchived.id]);
    expect(fs.existsSync(pinnedArchived.worktreePath)).toBe(true);
    expect(fs.existsSync(cronArchived.worktreePath)).toBe(true);
    expect(fs.existsSync(plainArchived.worktreePath)).toBe(false);
  });

  it('triggers shared scheduler asynchronously when archiveDaemonSessions archives a worktree session and restores cleanly after unarchive', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 15);
    const session = await makeRetainedSession(target, {
      slug: 'archive-trigger-roundtrip',
      dirty: true,
      activity: '2026-01-05T00:00:00.000Z',
    });
    const activeKept = await makeRetainedSession(target, {
      slug: 'active-stays',
      activity: '2026-01-01T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([target.runtime]);
    // Use a long interval so periodic ticks cannot explain the immediate sweep.
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      // Wait for startup discovery/sweep to go idle.
      await vi.waitFor(() => expect(controller.activeWork).toBe(false), {
        timeout: 15_000,
      });
      expect(fs.existsSync(session.worktreePath)).toBe(true);
      expect(fs.existsSync(activeKept.worktreePath)).toBe(true);

      // Archive without passing workspaceRegistry — coordinator linkage must
      // wake the shared retention scheduler automatically.
      const archived = await archiveDaemonSessions({
        sessionIds: [session.id],
        service: target.service,
        bridge: { closeSession: async () => {} },
        coordinator,
      });
      expect(archived.archived).toEqual([session.id]);
      expect(archived.errors).toEqual([]);

      await vi.waitFor(
        () => {
          expect(fs.existsSync(session.worktreePath)).toBe(false);
          expect(controller.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
      expect(fs.existsSync(activeKept.worktreePath)).toBe(true);

      // Unarchive and restore — dirty content captured by v3 delta snapshot
      // must come back byte-for-byte.
      const unarchived = await unarchiveDaemonSessions({
        sessionIds: [session.id],
        service: target.service,
        coordinator,
      });
      expect(unarchived.unarchived).toEqual([session.id]);
      expect(unarchived.errors).toEqual([]);

      const restored = await runWithWorkspaceRuntimeStorage(
        target.runtime,
        () =>
          restoreWorktreeFromSessionSnapshot({
            runtime: target.runtime,
            sessionId: session.id,
            archiveCoordinator: coordinator,
          }),
      );
      expect(restored.reconstructed).toBe(true);
      expect(
        fs.readFileSync(path.join(session.worktreePath, 'tracked.txt'), 'utf8'),
      ).toBe('dirty-archive-trigger-roundtrip\n');
      expect(
        fs.readFileSync(path.join(session.worktreePath, 'untracked.bin')),
      ).toEqual(Buffer.from([0, 1, 2, 255]));
      expect(
        fs.existsSync(path.join(session.worktreePath, 'delete-me.txt')),
      ).toBe(false);
    } finally {
      await controller.stop();
    }
  });

  it('triggerWorktreeRetentionSweep returns false without an active scheduler and true when active', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 15);
    const registry = createWorkspaceRegistry([target.runtime]);
    expect(triggerWorktreeRetentionSweep(registry)).toBe(false);

    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
    } finally {
      await controller.stop();
    }
    expect(triggerWorktreeRetentionSweep(registry)).toBe(false);
  });

  it('evicts clean active sessions with merged or closed PRs before older in-progress sessions', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 2);

    const activeNoPr = await makeRetainedSession(target, {
      slug: 'active-no-pr',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeNoPrSecond = await makeRetainedSession(target, {
      slug: 'active-no-pr-second',
      activity: '2026-01-01T12:00:00.000Z',
    });
    const activeOpenPr = await makeRetainedSession(target, {
      slug: 'active-open-pr',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const cleanMergedPr = await makeRetainedSession(target, {
      slug: 'active-merged-clean',
      activity: '2026-01-08T00:00:00.000Z',
    });
    const cleanClosedPr = await makeRetainedSession(target, {
      slug: 'active-closed-clean',
      activity: '2026-01-09T00:00:00.000Z',
    });

    await upsertSessionPr(
      prPathForSession(activeOpenPr.sidecarPath, activeOpenPr.id),
      {
        number: 101,
        url: 'https://github.com/org/repo/pull/101',
        state: 'open',
      },
    );
    await upsertSessionPr(
      prPathForSession(cleanMergedPr.sidecarPath, cleanMergedPr.id),
      {
        number: 102,
        url: 'https://github.com/org/repo/pull/102',
        state: 'merged',
      },
    );
    await upsertSessionPr(
      prPathForSession(cleanClosedPr.sidecarPath, cleanClosedPr.id),
      {
        number: 103,
        url: 'https://github.com/org/repo/pull/103',
        state: 'closed',
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    // Both terminal clean sessions evict (older first), preserving all
    // in-progress sessions despite their older timestamps. The open-PR
    // session is protected and does not consume the active quota.
    expect(report.removed).toEqual([cleanMergedPr.id, cleanClosedPr.id]);
    expect(fs.existsSync(activeNoPr.worktreePath)).toBe(true);
    expect(fs.existsSync(activeNoPrSecond.worktreePath)).toBe(true);
    expect(fs.existsSync(activeOpenPr.worktreePath)).toBe(true);
    expect(fs.existsSync(cleanMergedPr.worktreePath)).toBe(false);
    expect(fs.existsSync(cleanClosedPr.worktreePath)).toBe(false);
  });

  it('does not demote a merged-PR session when its worktree has uncommitted work', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const activeOld = await makeRetainedSession(target, {
      slug: 'active-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const dirtyMergedPr = await makeRetainedSession(target, {
      slug: 'active-merged-dirty',
      dirty: true,
      activity: '2026-01-09T00:00:00.000Z',
    });

    await upsertSessionPr(
      prPathForSession(dirtyMergedPr.sidecarPath, dirtyMergedPr.id),
      {
        number: 201,
        url: 'https://github.com/org/repo/pull/201',
        state: 'merged',
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([activeOld.id]);
    expect(fs.existsSync(dirtyMergedPr.worktreePath)).toBe(true);
  });

  it('keeps a multi-PR session in the active tier when any bound PR is open or has unknown state', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 2);

    const activeOld = await makeRetainedSession(target, {
      slug: 'active-oldest',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeOldSecond = await makeRetainedSession(target, {
      slug: 'active-oldest-second',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const mixedPr = await makeRetainedSession(target, {
      slug: 'mixed-pr',
      activity: '2026-01-08T00:00:00.000Z',
    });
    const unknownStatePr = await makeRetainedSession(target, {
      slug: 'unknown-state-pr',
      activity: '2026-01-09T00:00:00.000Z',
    });

    const mixedPath = prPathForSession(mixedPr.sidecarPath, mixedPr.id);
    await upsertSessionPr(mixedPath, {
      number: 301,
      url: 'https://github.com/org/repo/pull/301',
      state: 'merged',
    });
    await upsertSessionPr(mixedPath, {
      number: 302,
      url: 'https://github.com/org/repo/pull/302',
      state: 'open',
    });
    await upsertSessionPr(
      prPathForSession(unknownStatePr.sidecarPath, unknownStatePr.id),
      {
        number: 303,
        url: 'https://github.com/org/repo/pull/303',
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([activeOld.id]);
    expect(fs.existsSync(activeOldSecond.worktreePath)).toBe(true);
    expect(fs.existsSync(mixedPr.worktreePath)).toBe(true);
    expect(fs.existsSync(unknownStatePr.worktreePath)).toBe(true);
  });

  it('preserves corrupt or unreadable PR sidecars conservatively without aborting the sweep', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 2);

    const activeOld = await makeRetainedSession(target, {
      slug: 'active-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeOldSecond = await makeRetainedSession(target, {
      slug: 'active-old-second',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const activeOldThird = await makeRetainedSession(target, {
      slug: 'active-old-third',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const corruptPr = await makeRetainedSession(target, {
      slug: 'corrupt-pr',
      activity: '2026-01-05T00:00:00.000Z',
    });
    const dirPr = await makeRetainedSession(target, {
      slug: 'dir-pr',
      activity: '2026-01-06T00:00:00.000Z',
    });

    fs.writeFileSync(
      prPathForSession(corruptPr.sidecarPath, corruptPr.id),
      '{not-json',
    );
    fs.mkdirSync(prPathForSession(dirPr.sidecarPath, dirPr.id));

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([activeOld.id]);
    expect(fs.existsSync(activeOldSecond.worktreePath)).toBe(true);
    expect(fs.existsSync(activeOldThird.worktreePath)).toBe(true);
    expect(fs.existsSync(corruptPr.worktreePath)).toBe(true);
    expect(fs.existsSync(dirPr.worktreePath)).toBe(true);
  });

  it('keeps clean merged-PR active sessions when active count is within maxRetained without probing PR sidecars or git status', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 2);

    const activeNoPr = await makeRetainedSession(target, {
      slug: 'active-no-pr',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const cleanMergedPr = await makeRetainedSession(target, {
      slug: 'active-merged-clean',
      activity: '2026-01-02T00:00:00.000Z',
    });
    await upsertSessionPr(
      prPathForSession(cleanMergedPr.sidecarPath, cleanMergedPr.id),
      {
        number: 401,
        url: 'https://github.com/org/repo/pull/401',
        state: 'merged',
      },
    );

    // The zero-probe contract is observable only at the probes themselves:
    // `removed=[]` plus preserved checkouts looks identical if tier ranking is
    // ever hoisted above the within-limit early return.
    const prRead = vi.spyOn(sessionPrService, 'readSessionPrsDetailed');
    const hasWork = vi.spyOn(gitWorktreeService, 'worktreeHasWork');

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([]);
    expect(fs.existsSync(activeNoPr.worktreePath)).toBe(true);
    expect(fs.existsSync(cleanMergedPr.worktreePath)).toBe(true);
    expect(prRead).not.toHaveBeenCalled();
    expect(hasWork).not.toHaveBeenCalled();
  });

  it('keeps a clean merged-PR candidate in the active tier and continues the sweep when its dirty probe rejects', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const activeOld = await makeRetainedSession(target, {
      slug: 'active-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const probeFailingPr = await makeRetainedSession(target, {
      slug: 'active-merged-probe-fails',
      activity: '2026-01-09T00:00:00.000Z',
    });
    await upsertSessionPr(
      prPathForSession(probeFailingPr.sidecarPath, probeFailingPr.id),
      {
        number: 601,
        url: 'https://github.com/org/repo/pull/601',
        state: 'merged',
      },
    );

    // A git probe failure (for example `index.lock` contention) must fail closed
    // as dirty for that candidate only: `collectEligible` awaits the ordering
    // outside any per-candidate try, so a rethrow would abort the whole cycle.
    const realHasWork = gitWorktreeService.worktreeHasWork;
    vi.spyOn(gitWorktreeService, 'worktreeHasWork').mockImplementation(
      async (worktreePath, ...rest) => {
        if (worktreePath === probeFailingPr.worktreePath) {
          throw new Error('fatal: Unable to create index.lock: File exists');
        }
        return realHasWork(worktreePath, ...rest);
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([activeOld.id]);
    expect(fs.existsSync(probeFailingPr.worktreePath)).toBe(true);
    expect(fs.existsSync(activeOld.worktreePath)).toBe(false);
  });

  it('does not trigger a retention sweep when archiving a non-worktree session', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 15);
    const plainSessionId = '11111111-2222-4333-8444-555555555555';
    const transcriptPath = path.join(
      path.dirname(target.service.getWorktreeSessionPath(plainSessionId)),
      `${plainSessionId}.jsonl`,
    );
    fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({
        version: 1,
        sessionId: plainSessionId,
        cwd: target.repo,
        type: 'user',
        role: 'user',
        timestamp: '2026-01-01T00:00:00.000Z',
        content: 'plain session without worktree',
      }) + '\n',
    );

    const registry = createWorkspaceRegistry([target.runtime]);
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(() => expect(controller.activeWork).toBe(false), {
        timeout: 15_000,
      });

      const listSpy = vi.spyOn(registry, 'list');
      const archived = await archiveDaemonSessions({
        sessionIds: [plainSessionId],
        service: target.service,
        bridge: { closeSession: async () => {} },
        coordinator,
        workspaceRegistry: registry,
      });
      expect(archived.archived).toEqual([plainSessionId]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(listSpy).not.toHaveBeenCalled();
    } finally {
      await controller.stop();
    }
  });

  it('coalesces a trigger arriving mid-sweep into an immediate follow-up cycle', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 15);
    const first = await makeRetainedSession(target, {
      slug: 'first-archived',
      archiveState: 'archived',
      activity: '2026-01-01T00:00:00.000Z',
    });
    let secondWorktreePath: string | undefined;

    const registry = createWorkspaceRegistry([target.runtime]);
    const realCapture = snapshotService.captureWorktreeSnapshot;
    let followUpRequested = false;
    vi.spyOn(snapshotService, 'captureWorktreeSnapshot').mockImplementation(
      async (...args) => {
        const captured = await realCapture(...args);
        if (!followUpRequested) {
          followUpRequested = true;
          const second = await makeRetainedSession(target, {
            slug: 'second-archived-mid-cycle',
            archiveState: 'archived',
            activity: '2026-01-02T00:00:00.000Z',
          });
          secondWorktreePath = second.worktreePath;
          expect(triggerWorktreeRetentionSweep(registry)).toBe(true);
        }
        return captured;
      },
    );

    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
      60 * 60 * 1000,
    );
    try {
      await vi.waitFor(
        () => {
          expect(followUpRequested).toBe(true);
          expect(secondWorktreePath).toBeDefined();
          expect(fs.existsSync(first.worktreePath)).toBe(false);
          expect(fs.existsSync(secondWorktreePath!)).toBe(false);
          expect(controller.activeWork).toBe(false);
        },
        { timeout: 15_000 },
      );
    } finally {
      await controller.stop();
    }
  });

  it('resolves equal recency inside the clean terminal-PR tier by canonical path', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const terminalAa = await makeRetainedSession(target, {
      slug: 'aa-terminal',
      activity: '2026-01-05T00:00:00.000Z',
    });
    const terminalZz = await makeRetainedSession(target, {
      slug: 'zz-terminal',
      activity: '2026-01-05T00:00:00.000Z',
    });
    for (const [idx, session] of [terminalAa, terminalZz].entries()) {
      await upsertSessionPr(prPathForSession(session.sidecarPath, session.id), {
        number: 500 + idx,
        url: `https://github.com/org/repo/pull/${500 + idx}`,
        state: 'merged',
      });
    }

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([terminalZz.id]);
    expect(fs.existsSync(terminalAa.worktreePath)).toBe(true);
    expect(fs.existsSync(terminalZz.worktreePath)).toBe(false);
  });
});
