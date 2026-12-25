/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  readWorktreeSessionStrict,
  writeWorktreeSession,
} from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { SessionOrganizationService } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import {
  worktreeHasPopulatedGitlink,
  GitWorktreeService,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
} from '../workspace-runtime-storage.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import {
  startWorktreeRetention,
  type RetentionFailureBackoff,
} from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';
import {
  git,
  snapshotFiles,
  useWorktreeRetentionFixture,
} from './__tests__/worktree-retention-fixture.js';

const failedJsonWrite = vi.hoisted(() => ({
  filePath: undefined as string | undefined,
  failAfterWrite: false,
  threwAfterWrite: false,
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/atomicFileWrite.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/atomicFileWrite.js')
      >();
    return {
      ...actual,
      atomicWriteJSON: vi.fn(
        async (
          filePath: string,
          data: unknown,
          options?: Parameters<typeof actual.atomicWriteJSON>[2],
        ) => {
          if (filePath === failedJsonWrite.filePath) {
            if (failedJsonWrite.failAfterWrite) {
              failedJsonWrite.filePath = undefined;
              failedJsonWrite.failAfterWrite = false;
              failedJsonWrite.threwAfterWrite = true;
              await actual.atomicWriteJSON(filePath, data, options);
              throw new Error('injected post-write persistence failure');
            }
            throw new Error('injected binding persistence failure');
          }
          return actual.atomicWriteJSON(filePath, data, options);
        },
      ),
    };
  },
);
const captureGate = vi.hoisted(() => ({
  barrier: undefined as
    | { captured: () => void; release: Promise<void> }
    | undefined,
  fails: false,
}));
const captureInit = vi.hoisted(() => ({
  worktreePath: undefined as string | undefined,
  home: undefined as string | undefined,
  sourceRepo: undefined as string | undefined,
  objectStore: undefined as string | undefined,
  sidecarPath: undefined as string | undefined,
  initializeAfterBinding: false,
  initialized: false,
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
      verifyRestoredWorktreeSnapshot: vi.fn(
        async (
          options: Parameters<typeof actual.verifyRestoredWorktreeSnapshot>[0],
        ) => {
          const matches = await actual.verifyRestoredWorktreeSnapshot(options);
          if (matches && captureInit.initializeAfterBinding) {
            expect(captureInit.sidecarPath).toBeDefined();
            const record = await readWorktreeSessionStrict(
              captureInit.sidecarPath!,
            );
            if (
              record.state !== 'valid' ||
              record.session.worktreeRemoved === undefined
            ) {
              return matches;
            }
          }
          if (
            matches &&
            captureInit.worktreePath !== undefined &&
            !captureInit.initialized &&
            path.resolve(options.worktreePath) ===
              path.resolve(captureInit.worktreePath)
          ) {
            expect(captureInit.home).toBeDefined();
            expect(captureInit.sourceRepo).toBeDefined();
            expect(captureInit.objectStore).toBeDefined();
            git(
              options.worktreePath,
              captureInit.home!,
              'clone',
              '--bare',
              captureInit.sourceRepo!,
              captureInit.objectStore!,
            );
            captureInit.initialized = true;
          }
          return matches;
        },
      ),
    };
  },
);
let root: string;
let coordinator: SessionArchiveCoordinator;
const { sweep } = useWorktreeRetentionFixture({
  onBeforeEach: () => {
    failedJsonWrite.filePath = undefined;
    failedJsonWrite.failAfterWrite = false;
    failedJsonWrite.threwAfterWrite = false;
    captureGate.barrier = undefined;
    captureGate.fails = false;
    captureInit.worktreePath = undefined;
    captureInit.home = undefined;
    captureInit.sourceRepo = undefined;
    captureInit.objectStore = undefined;
    captureInit.sidecarPath = undefined;
    captureInit.initializeAfterBinding = false;
    captureInit.initialized = false;
  },
  onState: (state) => {
    root = state.root;
    coordinator = state.coordinator;
  },
});

describe('worktree retention — recovery bindings and capture races', () => {
  vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

  it('retains the snapshot when the checkout may have been partly removed', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'partial-removal',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    ).mockImplementation(async () => {
      fs.rmSync(path.join(old.worktreePath, 'tracked.txt'), { force: true });
      return { success: false, error: 'injected partial removal' };
    });

    expect((await sweep(target)).removed).toEqual([]);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(
      fs
        .readdirSync(path.dirname(old.sidecarPath))
        .some((entry) => entry.endsWith('.worktree-snapshot.tar.gz')),
    ).toBe(true);
  });

  it('persists the recovery binding before physical removal', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'binding-before-removal',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const removeUserWorktree = GitWorktreeService.prototype.removeUserWorktree;
    const removal = vi
      .spyOn(GitWorktreeService.prototype, 'removeUserWorktree')
      .mockImplementation(async function (
        this: GitWorktreeService,
        ...args: Parameters<GitWorktreeService['removeUserWorktree']>
      ) {
        const current = await readWorktreeSessionStrict(old.sidecarPath);
        expect(current.state).toBe('valid');
        if (current.state !== 'valid')
          throw new Error('invalid binding record');
        const archiveKey = current.session.worktreeRemoved?.archiveKey;
        expect(archiveKey).toBeDefined();
        const archive = path.join(path.dirname(old.sidecarPath), archiveKey!);
        await expect(fs.promises.lstat(archive)).resolves.toMatchObject({
          nlink: 1,
        });
        await expect(
          fs.promises.lstat(`${archive.slice(0, -'.tar.gz'.length)}.json`),
        ).resolves.toMatchObject({
          nlink: 1,
        });
        return removeUserWorktree.apply(this, args);
      });

    expect((await sweep(target)).removed).toEqual([old.id]);
    expect(removal).toHaveBeenCalledOnce();
    await expectRetainedSnapshot(target, old);
  });

  it('refuses physical removal when the recovery binding cannot be persisted', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'binding-write-refused',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const removal = vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    );
    failedJsonWrite.filePath = old.sidecarPath;

    const backoff = new Map<string, RetentionFailureBackoff>();
    const outcome = await sweep(target, undefined, backoff);
    expect(outcome.removed).toEqual([]);
    expect(
      outcome.issues.some((message) =>
        message.includes('injected binding persistence failure'),
      ),
    ).toBe(true);
    expect(removal).not.toHaveBeenCalled();
    expect(fs.existsSync(old.worktreePath)).toBe(true);
    // A thrown binding-persistence failure backs off the candidate; without
    // that the next tick re-runs the capture at full cost.
    expect(backoff.get(old.id)?.failures).toBe(1);
    expect(backoff.get(old.id)?.retryAt).toBeGreaterThan(Date.now());

    const second = await sweep(target, undefined, backoff);
    expect(second.removed).toEqual([]);
    expect(second.issues).toEqual([]);
    expect(backoff.get(old.id)?.failures).toBe(1);
    const current = await readWorktreeSessionStrict(old.sidecarPath);
    expect(current.state).toBe('valid');
    if (current.state === 'valid') {
      expect(current.session.worktreeRemoved).toBeUndefined();
    }
  });

  it('persists the snapshot binding when removal fails after deleting the checkout', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'removed-before-prune-error',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const removeUserWorktree = GitWorktreeService.prototype.removeUserWorktree;
    vi.spyOn(
      GitWorktreeService.prototype,
      'removeUserWorktree',
    ).mockImplementation(async function (
      this: GitWorktreeService,
      ...args: Parameters<GitWorktreeService['removeUserWorktree']>
    ) {
      const actual = await removeUserWorktree.apply(this, args);
      return {
        ...actual,
        success: false,
        error: 'injected post-removal prune failure',
      };
    });

    expect((await sweep(target)).removed).toEqual([old.id]);

    await expectRetainedSnapshot(target, old);
  });

  it('retains an attempt pair when a populated gitlink appears during removal cleanup', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'populated-gitlink',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const archiveDir = path.dirname(old.sidecarPath);
    expect(snapshotFiles(archiveDir, old.id)).toEqual([]);
    const emptyChild = path.join(root, 'empty-submodule');
    fs.mkdirSync(emptyChild);
    git(emptyChild, target.home, 'init', '-q');
    git(emptyChild, target.home, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(
      emptyChild,
      target.home,
      '-c',
      'user.name=Retention Test',
      '-c',
      'user.email=retention@example.invalid',
      'commit',
      '--allow-empty',
      '-qm',
      'Empty child',
    );
    // An empty child keeps archive content unchanged while the submodule
    // object-store and populated state change independently.
    git(
      old.worktreePath,
      target.home,
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'add',
      '--force',
      emptyChild,
      'vendor',
    );
    git(
      old.worktreePath,
      target.home,
      '-c',
      'user.name=Retention Test',
      '-c',
      'user.email=retention@example.invalid',
      'commit',
      '-qm',
      'Record submodule',
    );
    git(old.worktreePath, target.home, 'submodule', 'deinit', '-f', 'vendor');
    const commonGitDir = git(
      old.worktreePath,
      target.home,
      'rev-parse',
      '--git-dir',
    );
    const objectStore = path.resolve(
      old.worktreePath,
      commonGitDir,
      'modules',
      'vendor',
    );
    expect(objectStore.startsWith(root + path.sep)).toBe(true);
    fs.rmSync(objectStore, { recursive: true, force: true });
    await expect(worktreeHasPopulatedGitlink(old.worktreePath)).resolves.toBe(
      false,
    );
    captureInit.worktreePath = old.worktreePath;
    captureInit.home = target.home;
    captureInit.sourceRepo = emptyChild;
    captureInit.objectStore = objectStore;
    captureInit.sidecarPath = old.sidecarPath;
    captureInit.initializeAfterBinding = true;
    const refusal = vi
      .spyOn(GitWorktreeService.prototype, 'removeUserWorktree')
      .mockResolvedValue({ success: false, error: 'injected refusal' });

    expect((await sweep(target)).removed).toEqual([]);
    expect(refusal).toHaveBeenCalledOnce();
    expect(captureInit.initialized).toBe(true);
    await expect(worktreeHasPopulatedGitlink(old.worktreePath)).resolves.toBe(
      true,
    );
    const snapshotNames = snapshotFiles(archiveDir, old.id);
    expect(snapshotNames).toHaveLength(2);
    const snapshotPath = snapshotNames.find((name) =>
      name.endsWith('.worktree-snapshot.tar.gz'),
    );
    expect(snapshotPath).toBeDefined();
    const selected = await selectWorktreeSnapshot({
      directory: archiveDir,
      sessionId: old.id,
      slug: old.sidecar.slug,
      archiveKey: path.basename(snapshotPath!),
    });
    expect(selected).toBeDefined();
    await expect(
      verifyRestoredWorktreeSnapshot({
        worktreePath: old.worktreePath,
        snapshotPath: selected!.snapshotPath,
        meta: selected!.meta,
      }),
    ).resolves.toBe(true);
    expect(fs.existsSync(old.worktreePath)).toBe(true);
  });

  it('does not accumulate snapshots for an already pending Git operation', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const old = await makeRetainedSession(target, {
      slug: 'already-pending',
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-02T00:00:00.000Z',
    });
    execFileSync('git', ['bisect', 'start'], {
      cwd: old.worktreePath,
      stdio: 'pipe',
    });

    expect((await sweep(target)).removed).toEqual([]);
    expect((await sweep(target)).removed).toEqual([]);

    expect(fs.existsSync(old.worktreePath)).toBe(true);
    expect(
      fs
        .readdirSync(path.dirname(old.sidecarPath))
        .some(
          (entry) =>
            entry.startsWith(`${old.id}.`) &&
            entry.includes('.worktree-snapshot.'),
        ),
    ).toBe(false);
  });

  it('protects live and pinned chats outside the eligible quota', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const pinned = await makeRetainedSession(target, {
      slug: 'old-pinned',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const deleted = await makeRetainedSession(target, {
      slug: 'eligible-old',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const live = await makeRetainedSession(target, {
      slug: 'live-extra',
      activity: '2026-01-04T00:00:00.000Z',
    });
    await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      new SessionOrganizationService(target.repo).updateSessionOrganization(
        pinned.id,
        { isPinned: true },
      ),
    );
    Object.assign(target.runtime.bridge, {
      getSessionSummary: (id: string) => {
        if (id === live.id) return { hasActivePrompt: true };
        throw Object.assign(new Error('not found'), {
          name: 'SessionNotFoundError',
          code: 'session_not_found',
        });
      },
    });

    expect((await sweep(target)).removed).toEqual([deleted.id]);
    await expectRetainedSnapshot(target, deleted);
    for (const session of [pinned, newest, live]) {
      expect(fs.existsSync(session.worktreePath)).toBe(true);
    }
  });

  it.each([0, 1])(
    'refuses a shared root when the other limit is %s',
    async (otherLimit) => {
      const primary = makeRetentionRepo(root, 'primary');
      const sibling = makeRetentionRepo(root, 'secondary');
      const nested = path.join(primary.repo, 'nested');
      fs.mkdirSync(nested);
      const siblingScope = {
        ...sibling.runtime,
        workspaceCwd: nested,
      };
      const registry = createWorkspaceRegistry([primary.runtime, siblingScope]);
      configureRetention(primary, 1);
      configureRetention({ ...sibling, repo: nested }, otherLimit);
      const session = await makeRetainedSession(primary, {
        slug: 'must-survive',
      });
      const result = await sweep(primary, registry);
      expect(result.removed).toEqual([]);
      expect(result.skipped).toContain('management root is shared');
      expect(fs.existsSync(session.worktreePath)).toBe(true);
      expect(
        fs
          .readdirSync(path.dirname(session.sidecarPath))
          .some((file) => file.includes('.worktree-snapshot.')),
      ).toBe(false);
    },
  );

  it('keeps untrusted shared roots in the ownership collision proof', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const oldest = await makeRetainedSession(target, {
      slug: 'trusted-target',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'trusted-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const sibling = makeRetentionRepo(root, 'untrusted-sibling');
    const nested = path.join(target.repo, 'untrusted-nested');
    fs.mkdirSync(nested);
    const untrusted = {
      ...sibling.runtime,
      workspaceCwd: nested,
      workspaceId: 'untrusted-shared-root',
      trusted: false,
    };
    const otherId = '00000000-0000-4000-8000-0000000000b1';
    const otherSidecar =
      createWorkspaceRuntimeSessionService(untrusted).getWorktreeSessionPath(
        otherId,
      );
    const current = await readWorktreeSessionStrict(oldest.sidecarPath);
    expect(current.state).toBe('valid');
    if (current.state !== 'valid') {
      throw new Error('The ownership fixture must have a valid sidecar');
    }
    await writeWorktreeSession(otherSidecar, {
      ...current.session,
      workspaceCwd: nested,
    });

    const shared = await sweep(
      target,
      createWorkspaceRegistry([target.runtime, untrusted]),
    );
    expect(shared.removed).toEqual([]);
    expect(shared.skipped).toContain('management root is shared');
    expect(fs.existsSync(oldest.worktreePath)).toBe(true);
    expect(snapshotFiles(path.dirname(oldest.sidecarPath), oldest.id)).toEqual(
      [],
    );

    const independent = await sweep(
      target,
      createWorkspaceRegistry([
        target.runtime,
        { ...untrusted, workspaceCwd: sibling.repo },
      ]),
    );
    expect(independent.removed).toEqual([oldest.id]);
    await expectRetainedSnapshot(target, oldest);
    expect(fs.existsSync(otherSidecar)).toBe(true);
  });

  it.each([-1, 1.5, '15', null])(
    'pauses for invalid maxRetained %j instead of coercing the quota',
    async (value) => {
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, value);
      const session = await makeRetainedSession(target, {
        slug: 'invalid-limit',
        dirty: true,
      });

      await expect(sweep(target)).rejects.toThrow(
        'worktree.maxRetained must be a nonnegative safe integer; retention is paused',
      );
      expect(fs.existsSync(session.worktreePath)).toBe(true);
      expect(fs.existsSync(session.transcriptPath)).toBe(true);
      expect(
        snapshotFiles(path.dirname(session.sidecarPath), session.id),
      ).toEqual([]);
    },
  );

  it('vetoes a real pin made during capture without accumulating attempt pairs', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'pin-during-capture',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'pin-capture-newer-control',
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
      await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        new SessionOrganizationService(target.repo).updateSessionOrganization(
          session.id,
          { isPinned: true },
        ),
      );
    } finally {
      resumeCapture();
    }

    expect((await sweeping).removed).toEqual([]);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(session.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-pin-during-capture\n');
    const attempts = snapshotFiles(
      path.dirname(session.sidecarPath),
      session.id,
    );
    expect(attempts).toEqual([]);
    const binding = await readWorktreeSessionStrict(session.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
    expect((await sweep(target)).removed).toEqual([]);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual(attempts);
  });

  it('preserves an empty directory created after capture', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'late-empty-directory',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'empty-directory-newer-control',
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
    const lateEmpty = path.join(session.worktreePath, 'late-empty');

    const sweeping = sweep(target);
    try {
      await captured;
      await fs.promises.mkdir(lateEmpty);
    } finally {
      resumeCapture();
    }

    expect((await sweeping).removed).toEqual([]);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(fs.existsSync(lateEmpty)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toHaveLength(2);
    const preserved = await readWorktreeSessionStrict(session.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toBeUndefined();
    }

    await fs.promises.rmdir(lateEmpty);
    expect((await sweep(target)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('rejects a same-root runtime registered during capture and allows a later control sweep', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'late-shared-root',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'late-root-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const sibling = makeRetentionRepo(root, 'late-sibling');
    const nested = path.join(target.repo, 'late-nested');
    fs.mkdirSync(nested);
    const lateRuntime = {
      ...sibling.runtime,
      workspaceId: 'late-shared-root',
      workspaceCwd: nested,
      trusted: false,
    };
    const registry = createWorkspaceRegistry([target.runtime]);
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

    const sweeping = sweep(target, registry);
    try {
      await captured;
      registry.add(lateRuntime);
    } finally {
      resumeCapture();
    }

    const rejected = await sweeping;
    expect(rejected.removed).toEqual([]);
    expect(rejected.skipped).toContain(session.id);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toEqual([]);
    const preserved = await readWorktreeSessionStrict(session.sidecarPath);
    expect(preserved.state).toBe('valid');
    if (preserved.state === 'valid') {
      expect(preserved.session.worktreeRemoved).toBeUndefined();
    }

    expect(
      (await sweep(target, createWorkspaceRegistry([target.runtime]))).removed,
    ).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });

  it('contains malformed sibling settings without weakening shared-root refusal', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'healthy-with-invalid-sibling',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newest = await makeRetainedSession(target, {
      slug: 'newest-with-invalid-sibling',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const sibling = makeRetentionRepo(root, 'sibling');
    configureRetention(sibling, 'raw');
    const registry = createWorkspaceRegistry([target.runtime, sibling.runtime]);
    expect((await sweep(target, registry)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
    expect(fs.existsSync(newest.worktreePath)).toBe(true);

    const sharedCandidate = await makeRetainedSession(target, {
      slug: 'protected-by-invalid-shared-settings',
      activity: '2026-01-03T00:00:00.000Z',
    });
    const shared = makeRetentionRepo(root, 'shared');
    const nested = path.join(target.repo, 'nested');
    fs.mkdirSync(nested);
    configureRetention({ ...shared, repo: nested }, 'raw');
    const sharedRegistry = createWorkspaceRegistry([
      target.runtime,
      { ...shared.runtime, workspaceCwd: nested },
    ]);
    const sharedReport = await sweep(target, sharedRegistry);
    expect(sharedReport.skipped).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          'retention settings cannot be read for this root:',
        ),
      ]),
    );
    expect(fs.existsSync(newest.worktreePath)).toBe(true);
    expect(fs.existsSync(sharedCandidate.worktreePath)).toBe(true);
    expect(snapshotFiles(path.dirname(newest.sidecarPath), newest.id)).toEqual(
      [],
    );
  });

  it('drains real retention filesystem work before stop resolves', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'stop-drain',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'stop-drain-newer-control',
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
    const registry = createWorkspaceRegistry([target.runtime]);
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
    );
    await captured;
    let stopped = false;
    const stopping = controller.stop().then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    expect(controller.activeWork).toBe(true);
    expect(fs.existsSync(session.worktreePath)).toBe(true);

    resumeCapture();
    await stopping;

    expect(controller.activeWork).toBe(false);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toHaveLength(2);
    const binding = await readWorktreeSessionStrict(session.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
  });

  it('waits out a stop initiated during the last scope validation', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const session = await makeRetainedSession(target, {
      slug: 'stop-after-binding',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'stop-after-binding-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const registry = createWorkspaceRegistry([target.runtime]);
    const getRepoTopLevel = GitWorktreeService.prototype.getRepoTopLevel;
    let gateReached = false;
    let scopeStopped: Promise<void> | undefined;
    let notifyGate!: () => void;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      notifyGate = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const controller = startWorktreeRetention(
      target.runtime,
      registry,
      coordinator,
    );
    vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    ).mockImplementation(async function (this: GitWorktreeService) {
      const root = await getRepoTopLevel.call(this);
      if (!gateReached) {
        const state = await readWorktreeSessionStrict(session.sidecarPath);
        if (
          state.state === 'valid' &&
          state.session.worktreeRemoved !== undefined
        ) {
          gateReached = true;
          scopeStopped = controller.stop();
          notifyGate();
          await resume;
        }
      }
      return root;
    });

    await gate;
    let stopped = false;
    const stopping = scopeStopped!.then(() => {
      stopped = true;
    });
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      expect(controller.activeWork).toBe(true);
      expect(fs.existsSync(session.worktreePath)).toBe(true);
    } finally {
      release();
      await stopping;
    }

    expect(gateReached).toBe(true);
    expect(controller.activeWork).toBe(false);
    expect(fs.existsSync(session.worktreePath)).toBe(true);
    expect(
      snapshotFiles(path.dirname(session.sidecarPath), session.id),
    ).toHaveLength(2);
    const binding = await readWorktreeSessionStrict(session.sidecarPath);
    expect(binding.state).toBe('valid');
    if (binding.state === 'valid') {
      expect(binding.session.worktreeRemoved).toBeUndefined();
    }
    expect((await sweep(target, registry)).removed).toEqual([session.id]);
    await expectRetainedSnapshot(target, session);
  });
});
