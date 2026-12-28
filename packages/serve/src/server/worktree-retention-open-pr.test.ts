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
import { upsertSessionPr } from '@qwen-code/qwen-code-core/services/session-pr-service.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { hasOpenOwnedSessionPr } from './worktree-retention-pr-guard.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

function prPathForSession(sidecarPath: string, sessionId: string): string {
  return path.join(path.dirname(sidecarPath), `${sessionId}.pr.json`);
}

function writeWorktreeSettings(
  target: RetentionTestRuntime,
  worktree: Record<string, unknown>,
): void {
  const dir = path.join(target.repo, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ $version: 4, worktree }),
  );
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
    id: `open-pr-retention-${sessionId}`,
    cron: '0 0 * * *',
    prompt: 'retention fixture; do not execute',
    recurring: true,
    createdAt: 0,
    lastFiredAt: null,
    enabled: true,
    sessionMode: 'persistent',
    sessionId,
  };
}

describe('worktree retention open PR protection and archive cleanup', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-retention-open-pr-')),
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

  it('protects open owned PR sessions and excludes them from the maxRetained quota', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const protectedCreated = await makeRetainedSession(target, {
      slug: 'protected-created',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const protectedLegacy = await makeRetainedSession(target, {
      slug: 'protected-legacy',
      activity: '2026-01-01T12:00:00.000Z',
    });
    const evictableOld = await makeRetainedSession(target, {
      slug: 'evictable-old',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const evictableNew = await makeRetainedSession(target, {
      slug: 'evictable-new',
      activity: '2026-01-03T00:00:00.000Z',
    });

    await upsertSessionPr(
      prPathForSession(protectedCreated.sidecarPath, protectedCreated.id),
      {
        number: 1101,
        url: 'https://github.com/org/repo/pull/1101',
        state: 'open',
        source: 'create',
      },
    );
    await upsertSessionPr(
      prPathForSession(protectedLegacy.sidecarPath, protectedLegacy.id),
      {
        number: 1102,
        url: 'https://github.com/org/repo/pull/1102',
        state: 'open',
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([evictableOld.id]);
    expect(fs.existsSync(protectedCreated.worktreePath)).toBe(true);
    expect(fs.existsSync(protectedLegacy.worktreePath)).toBe(true);
    expect(fs.existsSync(evictableOld.worktreePath)).toBe(false);
    expect(fs.existsSync(evictableNew.worktreePath)).toBe(true);
  });

  it('keeps merged or closed PR sessions eligible for eviction', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const mergedPr = await makeRetainedSession(target, {
      slug: 'merged-pr',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const closedPr = await makeRetainedSession(target, {
      slug: 'closed-pr',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const activeNew = await makeRetainedSession(target, {
      slug: 'active-new',
      activity: '2026-01-04T00:00:00.000Z',
    });

    await upsertSessionPr(prPathForSession(mergedPr.sidecarPath, mergedPr.id), {
      number: 1201,
      url: 'https://github.com/org/repo/pull/1201',
      state: 'merged',
      source: 'create',
    });
    await upsertSessionPr(prPathForSession(closedPr.sidecarPath, closedPr.id), {
      number: 1202,
      url: 'https://github.com/org/repo/pull/1202',
      state: 'closed',
      source: 'worktree',
    });

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([mergedPr.id, closedPr.id]);
    expect(fs.existsSync(mergedPr.worktreePath)).toBe(false);
    expect(fs.existsSync(closedPr.worktreePath)).toBe(false);
    expect(fs.existsSync(activeNew.worktreePath)).toBe(true);
  });

  it('does not protect open review-only PR bindings', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);

    const reviewOpenOld = await makeRetainedSession(target, {
      slug: 'review-open-old',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const activeNew = await makeRetainedSession(target, {
      slug: 'active-new',
      activity: '2026-01-03T00:00:00.000Z',
    });

    await upsertSessionPr(
      prPathForSession(reviewOpenOld.sidecarPath, reviewOpenOld.id),
      {
        number: 1301,
        url: 'https://github.com/org/repo/pull/1301',
        state: 'open',
        source: 'review',
      },
    );

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([reviewOpenOld.id]);
    expect(fs.existsSync(reviewOpenOld.worktreePath)).toBe(false);
    expect(fs.existsSync(activeNew.worktreePath)).toBe(true);
  });

  it('preserves active and archived worktrees when maxRetained is 0 and cleanArchived is false', async () => {
    const target = makeRetentionRepo(root, 'primary');
    writeWorktreeSettings(target, { maxRetained: 0, cleanArchived: false });

    const active = await makeRetainedSession(target, {
      slug: 'active-kept',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const archived = await makeRetainedSession(target, {
      slug: 'archived-kept',
      archiveState: 'archived',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const report = await sweep(target);
    expect(report).toEqual({ removed: [], skipped: [], issues: [] });
    expect(fs.existsSync(active.worktreePath)).toBe(true);
    expect(fs.existsSync(archived.worktreePath)).toBe(true);
  });

  it('evicts eligible archived worktrees when maxRetained is 0 and cleanArchived is true', async () => {
    const target = makeRetentionRepo(root, 'primary');
    writeWorktreeSettings(target, { maxRetained: 0, cleanArchived: true });

    const active = await makeRetainedSession(target, {
      slug: 'active-kept',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const archivedOpenPr = await makeRetainedSession(target, {
      slug: 'archived-open-pr',
      archiveState: 'archived',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const archivedEligible = await makeRetainedSession(target, {
      slug: 'archived-eligible',
      dirty: true,
      archiveState: 'archived',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const archivedReviewOpen = await makeRetainedSession(target, {
      slug: 'archived-review-open',
      archiveState: 'archived',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const archivedMergedPr = await makeRetainedSession(target, {
      slug: 'archived-merged-pr',
      archiveState: 'archived',
      activity: '2026-01-04T00:00:00.000Z',
    });
    const archivedPinned = await makeRetainedSession(target, {
      slug: 'archived-pinned',
      archiveState: 'archived',
      activity: '2026-01-05T00:00:00.000Z',
    });
    const archivedCron = await makeRetainedSession(target, {
      slug: 'archived-cron',
      archiveState: 'archived',
      activity: '2026-01-06T00:00:00.000Z',
    });

    await upsertSessionPr(
      prPathForSession(archivedOpenPr.sidecarPath, archivedOpenPr.id),
      {
        number: 1401,
        url: 'https://github.com/org/repo/pull/1401',
        state: 'open',
        source: 'create',
      },
    );
    await upsertSessionPr(
      prPathForSession(archivedReviewOpen.sidecarPath, archivedReviewOpen.id),
      {
        number: 1402,
        url: 'https://github.com/org/repo/pull/1402',
        state: 'open',
        source: 'review',
      },
    );
    await upsertSessionPr(
      prPathForSession(archivedMergedPr.sidecarPath, archivedMergedPr.id),
      {
        number: 1403,
        url: 'https://github.com/org/repo/pull/1403',
        state: 'merged',
        source: 'create',
      },
    );
    await runWithWorkspaceRuntimeStorage(target.runtime, async () => {
      await new SessionOrganizationService(
        target.repo,
      ).updateSessionOrganization(archivedPinned.id, { isPinned: true });
    });
    await writeScheduledTaskFile(target, [persistentTask(archivedCron.id)]);

    const report = await sweep(target);
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([
      archivedEligible.id,
      archivedReviewOpen.id,
      archivedMergedPr.id,
    ]);
    expect(fs.existsSync(active.worktreePath)).toBe(true);
    expect(fs.existsSync(archivedOpenPr.worktreePath)).toBe(true);
    expect(fs.existsSync(archivedPinned.worktreePath)).toBe(true);
    expect(fs.existsSync(archivedCron.worktreePath)).toBe(true);
    expect(fs.existsSync(archivedEligible.worktreePath)).toBe(false);
    expect(fs.existsSync(archivedReviewOpen.worktreePath)).toBe(false);
    expect(fs.existsSync(archivedMergedPr.worktreePath)).toBe(false);
    await expectRetainedSnapshot(target, archivedEligible);
  });

  it('pauses retention when cleanArchived is not a boolean', async () => {
    const target = makeRetentionRepo(root, 'primary');
    writeWorktreeSettings(target, { maxRetained: 15, cleanArchived: 'yes' });
    await makeRetainedSession(target, { slug: 'must-survive' });
    await expect(sweep(target)).rejects.toThrow(
      'worktree.cleanArchived must be a boolean',
    );
  });
});

describe('hasOpenOwnedSessionPr', () => {
  let root: string;
  let sidecarPath: string;

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-pr-guard-')),
    );
    sidecarPath = path.join(root, 'session.worktree.json');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('treats an absent PR sidecar as unprotected', async () => {
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      false,
    );
  });

  it('protects open non-review bindings and ignores terminal or review-only bindings', async () => {
    const prPath = prPathForSession(sidecarPath, 'session');
    await upsertSessionPr(prPath, {
      number: 1501,
      url: 'https://github.com/org/repo/pull/1501',
      state: 'open',
      source: 'worktree',
    });
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      true,
    );

    await upsertSessionPr(prPath, {
      number: 1502,
      url: 'https://github.com/org/repo/pull/1502',
      state: 'open',
      source: 'review',
    });
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      true,
    );

    fs.writeFileSync(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 1503,
            url: 'https://github.com/org/repo/pull/1503',
            createdAt: '2026-01-01T00:00:00.000Z',
            state: 'open',
            source: 'review',
          },
        ],
      }),
    );
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      false,
    );

    fs.writeFileSync(
      prPath,
      JSON.stringify({
        prs: [
          {
            number: 1504,
            url: 'https://github.com/org/repo/pull/1504',
            createdAt: '2026-01-01T00:00:00.000Z',
            state: 'merged',
            source: 'create',
          },
        ],
      }),
    );
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      false,
    );
  });

  it('preserves conservatively when the PR sidecar is corrupt or unreadable', async () => {
    const prPath = prPathForSession(sidecarPath, 'session');
    fs.writeFileSync(prPath, '{not-json');
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      true,
    );

    fs.rmSync(prPath);
    fs.mkdirSync(prPath);
    await expect(hasOpenOwnedSessionPr(sidecarPath, 'session')).resolves.toBe(
      true,
    );
  });
});
