/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import {
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
} from './worktree-orphan-cleanup.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  persistentTask,
  snapshotFiles,
  useWorktreeRetentionFixture,
  writeScheduledTaskFile,
} from './__tests__/worktree-retention-fixture.js';

const captureGate = vi.hoisted(() => ({
  barrier: undefined as
    | { captured: () => void; release: Promise<void> }
    | undefined,
  fails: false,
}));
vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-service.js')
      >();
    const capture = actual.captureWorktreeSnapshot;
    return {
      ...actual,
      captureWorktreeSnapshot: vi.fn(
        async (
          options: Parameters<typeof actual.captureWorktreeSnapshot>[0],
        ) => {
          if (captureGate.fails) {
            throw new Error('injected capture failure');
          }
          const result = await capture(options);
          if (captureGate.barrier) {
            captureGate.barrier.captured();
            await captureGate.barrier.release;
          }
          return result;
        },
      ),
    };
  },
);
let root: string;
const { sweep } = useWorktreeRetentionFixture({
  onBeforeEach: () => {
    captureGate.barrier = undefined;
    captureGate.fails = false;
  },
  onState: (state) => {
    root = state.root;
  },
});

describe('worktree retention — scheduled tasks and archive state conflicts', () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it.each([
    ['enabled', true, true, false],
    ['disabled', false, true, true],
    ['unbound', true, false, true],
  ] as const)(
    'handles scheduled-task binding %s without globally disabling retention',
    async (_name, enabled, bound, shouldRemove) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const session = await makeRetainedSession(target, {
        slug: 'scheduled-binding',
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(target, {
        slug: 'scheduled-newer-control',
        activity: '2026-01-02T00:00:00.000Z',
      });
      await writeScheduledTaskFile(target, [
        persistentTask(bound ? session.id : undefined, enabled),
      ]);

      const result = await sweep(target);

      expect(result.removed).toEqual(shouldRemove ? [session.id] : []);
      expect(fs.existsSync(session.worktreePath)).toBe(!shouldRemove);
      if (shouldRemove) {
        await expectRetainedSnapshot(target, session);
      } else {
        expect(
          snapshotFiles(path.dirname(session.sidecarPath), session.id),
        ).toEqual([]);
      }
    },
  );

  it('pauses for an unreadable task store and treats confirmed deletion as empty', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'unreadable-task-store',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newer-readable-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const taskFile = await writeScheduledTaskFile(target, '{bad-json');

    const paused = await sweep(target);
    expect(paused.removed).toEqual([]);
    expect(paused.issues.join('\n')).toContain('Malformed JSON');
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);

    fs.unlinkSync(taskFile);
    expect((await sweep(target)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('vetoes a task enabled during capture and removes the redundant pair', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'task-enabled-during-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'task-enabled-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    let resumeCapture = () => {};
    let markCaptured = () => {};
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve;
    });
    captureGate.barrier = {
      captured: markCaptured,
      release: new Promise<void>((resolve) => {
        resumeCapture = resolve;
      }),
    };

    const sweeping = sweep(target);
    try {
      await captured;
      await writeScheduledTaskFile(target, [persistentTask(session.id)]);
    } finally {
      resumeCapture();
    }

    expect((await sweeping).removed).toEqual([]);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);
    expect((await sweep(target)).removed).toEqual([]);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);
  });

  it('vetoes a pin made after the removal binding is persisted', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'late-pin-after-binding',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'late-pin-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const isPinned = SessionOrganizationService.prototype.isSessionPinnedStrict;
    let becamePinned = false;
    vi.spyOn(
      SessionOrganizationService.prototype,
      'isSessionPinnedStrict',
    ).mockImplementation(async function (
      this: SessionOrganizationService,
      sessionId: string,
    ) {
      const current = await isPinned.call(this, sessionId);
      if (!becamePinned && sessionId === session.id) {
        const state = await readWorktreeSessionStrict(session.sidecarPath);
        if (
          state.state === 'valid' &&
          state.session.worktreeRemoved !== undefined
        ) {
          becamePinned = true;
          await runWithWorkspaceRuntimeStorage(target.runtime, () =>
            new SessionOrganizationService(
              target.repo,
            ).updateSessionOrganization(session.id, { isPinned: true }),
          );
          return isPinned.call(this, sessionId);
        }
      }
      return current;
    });

    expect((await sweep(target)).removed).toEqual([]);
    expect(becamePinned).toBe(true);
    expect(fs.existsSync(session.worktreePath)).toBe(true);

    await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      new SessionOrganizationService(target.repo).updateSessionOrganization(
        session.id,
        { isPinned: false },
      ),
    );
    expect((await sweep(target)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('vetoes a task enabled after the removal binding is persisted', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'late-task-after-binding',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'late-task-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const cronTasks = await import(
      '@qwen-code/qwen-code-core/services/cronTasksFile.js'
    );
    const readTasks = cronTasks.readCronTasks;
    let enabledLate = false;
    const reader = vi
      .spyOn(cronTasks, 'readCronTasks')
      .mockImplementation(async (workspaceCwd: string) => {
        const before = await readTasks(workspaceCwd);
        if (!enabledLate) {
          const state = await readWorktreeSessionStrict(session.sidecarPath);
          if (
            state.state === 'valid' &&
            state.session.worktreeRemoved !== undefined
          ) {
            enabledLate = true;
            await writeScheduledTaskFile(target, [persistentTask(session.id)]);
            return readTasks(workspaceCwd);
          }
        }
        return before;
      });

    expect((await sweep(target)).removed).toEqual([]);
    expect(enabledLate).toBe(true);
    expect(reader).toHaveBeenCalled();
    expect(fs.existsSync(session.worktreePath)).toBe(true);

    await writeScheduledTaskFile(target, []);
    expect((await sweep(target)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('reads scheduled-task protection only from the selected runtime storage', async () => {
    const primary = makeRetentionRepo(root, 'primary');
    const secondary = makeRetentionRepo(root, 'secondary');
    configureRetention(primary, 1);
    configureRetention(secondary, 1);
    const sessionId = randomUUID();
    const primarySession = await makeRetainedSession(primary, {
      sessionId,
      slug: 'primary-scheduled-binding',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(primary, {
      slug: 'primary-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const secondarySession = await makeRetainedSession(secondary, {
      sessionId,
      slug: 'secondary-same-session-id',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(secondary, {
      slug: 'secondary-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    await writeScheduledTaskFile(primary, [persistentTask(sessionId)]);
    const registry = createWorkspaceRegistry([
      primary.runtime,
      secondary.runtime,
    ]);

    expect((await sweep(primary, registry)).removed).toEqual([]);
    expect(fs.existsSync(primarySession.worktreePath)).toBe(true);
    expect((await sweep(secondary, registry)).removed).toEqual([sessionId]);
    await expectRetainedSnapshot(secondary, secondarySession);
  });

  it.each([
    {
      currentState: 'active',
      otherState: 'archived',
      malformed: false,
    },
    {
      currentState: 'archived',
      otherState: 'active',
      malformed: false,
    },
    {
      currentState: 'active',
      otherState: 'archived',
      malformed: true,
    },
    {
      currentState: 'archived',
      otherState: 'active',
      malformed: true,
    },
  ] as const)(
    'refuses a $otherState competing or unreadable owner for a $currentState removal',
    async ({ currentState, otherState, malformed }) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const session = await makeRetainedSession(target, {
        slug: 'cross-archive-owner',
        dirty: true,
        archiveState: currentState,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(target, {
        slug: 'cross-archive-newer-control',
        activity: '2026-01-02T00:00:00.000Z',
      });
      const otherId = randomUUID();
      const otherSidecar = target.service.getWorktreeSessionPathForArchiveState(
        otherId,
        otherState,
      );
      if (malformed) {
        fs.mkdirSync(path.dirname(otherSidecar), { recursive: true });
        fs.writeFileSync(otherSidecar, '{truncated');
      } else {
        await writeWorktreeSession(otherSidecar, { ...session.sidecar });
      }

      const plan = await preclassifyWorktreeCleanup(
        target.service,
        session.id,
        target.repo,
      );
      expect(plan).toBeDefined();
      const ownership = await verifyWorktreeCleanupOwnership(
        plan!,
        () => false,
      );
      expect(ownership).toEqual({
        ok: false,
        reason: malformed
          ? `unreadable sibling sidecar ${path.relative(
              path.dirname(path.dirname(session.sidecarPath)),
              otherSidecar,
            )}`
          : `checkout shared with ${otherId}.worktree.json`,
      });
      expect((await sweep(target)).removed).toEqual([]);
      expect(fs.existsSync(session.worktreePath)).toBe(true);
      expect(
        fs.readFileSync(path.join(session.worktreePath, 'untracked.bin')),
      ).toEqual(Buffer.from([0, 1, 2, 255]));
      const binding = await readWorktreeSessionStrict(session.sidecarPath);
      expect(binding.state).toBe('valid');
      if (binding.state === 'valid') {
        expect(binding.session.worktreeRemoved).toBeUndefined();
      }
      expect(
        snapshotFiles(path.dirname(session.sidecarPath), session.id),
      ).toEqual([]);
    },
  );

  it('allows a direct reset tombstone in the other archive state', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'cross-archive-reset',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'cross-archive-reset-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const tombstone = target.service.getWorktreeSessionPathForArchiveState(
      randomUUID(),
      'archived',
    );
    await writeWorktreeSession(tombstone, {
      ...session.sidecar,
      supersededBy: session.id,
    });

    expect((await sweep(target)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('preserves duplicate active/archived session state instead of choosing a copy', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'ambiguous-locations',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'unique-newer-location',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const service = createWorkspaceRuntimeSessionService(target.runtime);
    const archivedSidecar = service.getWorktreeSessionPathForArchiveState(
      session.id,
      'archived',
    );
    const archivedTranscript = path.join(
      path.dirname(archivedSidecar),
      `${session.id}.jsonl`,
    );
    fs.mkdirSync(path.dirname(archivedTranscript), { recursive: true });
    fs.copyFileSync(session.transcriptPath, archivedTranscript);
    fs.copyFileSync(session.sidecarPath, archivedSidecar);

    expect((await sweep(target)).skipped).toContain(
      `session archive location is not unique: ${session.id}`,
    );
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);

    fs.unlinkSync(archivedTranscript);
    expect((await sweep(target)).skipped).toContain(
      `session archive location is not unique: ${session.id}`,
    );
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);
  });

  it('does not let a plain non-Git workspace block an independent runtime', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'independent-plain-workspace',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newer-plain-workspace-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const secondary = makeRetentionRepo(root, 'secondary');
    const plain = path.join(root, 'plain-workspace');
    fs.mkdirSync(plain);
    const registry = createWorkspaceRegistry([
      target.runtime,
      {
        ...secondary.runtime,
        workspaceId: 'plain',
        workspaceCwd: plain,
      },
    ]);

    expect((await sweep(target, registry)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
  });

  it('preserves other roots when a candidate Git root is unreadable', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'unreadable-secondary-root',
      dirty: true,
    });
    const secondary = makeRetentionRepo(root, 'secondary');
    fs.rmSync(path.join(secondary.repo, '.git'), {
      recursive: true,
      force: true,
    });
    fs.mkdirSync(path.join(secondary.repo, '.git'));
    const registry = createWorkspaceRegistry([
      target.runtime,
      secondary.runtime,
    ]);

    await expect(sweep(target, registry)).rejects.toThrow(
      'Git metadata exists but the repository root is unavailable',
    );
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);
  });

  it('disables zero before any Git root discovery', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 0);
    await makeRetainedSession(target, { slug: 'must-survive' });
    const probe = vi.spyOn(GitWorktreeService.prototype, 'getRepoTopLevel');
    const result = await sweep(target);
    expect(result).toEqual({ removed: [], skipped: [], issues: [] });
    expect(probe).not.toHaveBeenCalled();
  });
});
