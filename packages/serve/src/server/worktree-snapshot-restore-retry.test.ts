/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anchorDetachedSnapshotCommit } from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  markWorkspaceSnapshotConsumerHistoryUnavailable,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import {
  pruneWorktreeSnapshots,
  SnapshotAnchorRestoreError,
  unanchorDetachedSnapshotCommit,
  unanchorDetachedSnapshotCommitWithRestore,
  WorktreeSnapshotPruneError,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';

function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'],
      HOME: home,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const anchorRestoreFailures = vi.hoisted(() => ({
  refs: new Set<string>(),
  injectedAttempts: [] as string[],
  currentRef: '',
  deletedRefs: new Set<string>(),
  flippedRefs: new Set<string>(),
  racingAnchor: new Map<string, string>(),
}));

vi.mock(
  '@qwen-code/qwen-code-core/utils/git-branches.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/utils/git-branches.js')
      >();
    return {
      ...actual,
      runGit: async (repoDir: string, args: string[]) => {
        const ref =
          args.find((arg) => arg.startsWith('refs/qwen-worktree-snapshots/')) ??
          '';
        if (ref.includes('/aggregate-')) {
          anchorRestoreFailures.currentRef = ref;
        }

        if (
          args.includes('update-ref') &&
          !args.includes('-d') &&
          anchorRestoreFailures.racingAnchor.has(ref)
        ) {
          const object = anchorRestoreFailures.racingAnchor.get(ref)!;
          anchorRestoreFailures.racingAnchor.delete(ref);
          const updateRef = args.indexOf('update-ref');
          await actual.runGit(repoDir, [
            ...args.slice(0, updateRef + 1),
            ref,
            object,
          ]);
        }
        if (
          anchorRestoreFailures.refs.has(ref) &&
          args.includes('update-ref') &&
          !args.includes('-d')
        ) {
          anchorRestoreFailures.injectedAttempts.push(ref);
          anchorRestoreFailures.refs.delete(ref);
          throw new Error(`injected restore failure for ${ref}`);
        }
        return actual.runGit(repoDir, args).then((result) => {
          if (
            ref.includes('/aggregate-') &&
            args.includes('update-ref') &&
            args.includes('-d')
          ) {
            anchorRestoreFailures.deletedRefs.add(ref);
          }
          return result;
        });
      },
    };
  },
);

let root: string;

afterEach(() => {
  anchorRestoreFailures.refs.clear();
  anchorRestoreFailures.deletedRefs.clear();
  anchorRestoreFailures.flippedRefs.clear();
  anchorRestoreFailures.racingAnchor.clear();
  anchorRestoreFailures.currentRef = '';
  anchorRestoreFailures.injectedAttempts = [];
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('pruned ref restoration', () => {
  it.each([false, true])(
    'retries every typed ref restoration after an aggregated consumer failure (nested prune group=%s)',
    async (wrapInPruneGroup) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-aggregate-'));
      const target = makeRetentionRepo(root, 'primary');
      const registry = createWorkspaceRegistry([target.runtime]);
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => undefined,
      );
      const history = await new WorkspaceRegistrationStore(
        target.repo,
        path.join(target.home, '.qwen'),
      ).readSnapshotConsumerHistory();
      expect(history.complete).toBe(true);
      const records: Array<{
        sessionId: string;
        ref: string;
        previousObject: string;
      }> = [];
      for (const sessionId of ['aggregate-first', 'aggregate-second']) {
        const worktree = path.join(root, `detached-${sessionId}`);
        git(target.repo, target.home, 'worktree', 'add', '--detach', worktree);
        fs.writeFileSync(path.join(worktree, `${sessionId}.txt`), 'base\n');
        git(worktree, target.home, 'add', '.');
        git(worktree, target.home, 'commit', '-qm', sessionId, '--no-verify');
        const previousObject = git(worktree, target.home, 'rev-parse', 'HEAD');
        git(
          target.repo,
          target.home,
          'worktree',
          'remove',
          '--force',
          worktree,
        );
        const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
        expect(
          await anchorDetachedSnapshotCommit(
            target.repo,
            sessionId,
            previousObject,
          ),
        ).toBe(true);
        records.push({ sessionId, ref, previousObject });
        anchorRestoreFailures.refs.add(ref);
      }
      for (const { ref, previousObject } of records) {
        expect(
          git(
            target.repo,
            target.home,
            'for-each-ref',
            '--format=%(objectname)',
            ref,
          ),
        ).toBe(previousObject);
      }
      anchorRestoreFailures.injectedAttempts = [];
      const failure = await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        async (directories) => {
          expect(directories).toBeDefined();
          try {
            await pruneWorktreeSnapshots({
              directories: [],
              repoDir: target.repo,
              withSnapshotConsumers: async (operation) =>
                operation(directories, () => {
                  const current = anchorRestoreFailures.currentRef;
                  if (
                    anchorRestoreFailures.deletedRefs.has(current) &&
                    !anchorRestoreFailures.flippedRefs.has(current)
                  ) {
                    anchorRestoreFailures.flippedRefs.add(current);
                    return false;
                  }
                  return true;
                }),
            });
          } catch (error) {
            if (wrapInPruneGroup) throw new AggregateError([error]);
            throw error;
          }
        },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (wrapInPruneGroup) {
        expect(failure).toBeInstanceOf(AggregateError);
      }
      const pruneFailure = (
        wrapInPruneGroup ? (failure as AggregateError).errors[0] : failure
      ) as WorktreeSnapshotPruneError;
      expect(pruneFailure).toBeInstanceOf(WorktreeSnapshotPruneError);
      expect(pruneFailure.partialReport).toEqual({
        removedGroups: 0,
        removedFiles: 0,
        freedBytes: 0,
      });
      expect(anchorRestoreFailures.deletedRefs).toEqual(
        new Set(records.map(({ ref }) => ref)),
      );
      expect(anchorRestoreFailures.injectedAttempts).toEqual(
        records.map(({ ref }) => ref),
      );
      const cause = pruneFailure.cause;
      expect(cause).toBeInstanceOf(AggregateError);
      expect((cause as AggregateError).errors).toHaveLength(2);
      for (const [index, { ref, previousObject }] of records.entries()) {
        const typed = (cause as AggregateError).errors[index];
        expect(typed).toBeInstanceOf(SnapshotAnchorRestoreError);
        expect((typed as SnapshotAnchorRestoreError).previousObject).toBe(
          previousObject,
        );
        expect(anchorRestoreFailures.refs.has(ref)).toBe(false);
      }

      for (const { ref } of records) {
        expect(
          git(
            target.repo,
            target.home,
            'for-each-ref',
            '--format=%(objectname)',
            ref,
          ),
        ).toBe('');
      }
      markWorkspaceSnapshotConsumerHistoryUnavailable(registry);
      anchorRestoreFailures.refs.add(records[1].ref);
      const callback = vi.fn(async () => {});
      const nextFailure = await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        callback,
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(nextFailure).toBeInstanceOf(SnapshotAnchorRestoreError);
      expect((nextFailure as SnapshotAnchorRestoreError).ref).toBe(
        records[1].ref,
      );
      expect((nextFailure as SnapshotAnchorRestoreError).previousObject).toBe(
        records[1].previousObject,
      );
      expect(callback).not.toHaveBeenCalled();
      expect(
        git(target.repo, target.home, 'rev-parse', '--verify', records[0].ref),
      ).toBe(records[0].previousObject);
      expect(
        git(
          target.repo,
          target.home,
          'for-each-ref',
          '--format=%(objectname)',
          records[1].ref,
        ),
      ).toBe('');
      await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        async (directories, canUnanchor, repositoryState) => {
          expect(directories).toBeUndefined();
          expect(canUnanchor()).toBe(false);
          expect(repositoryState).toBe('unknown');
          for (const { ref, previousObject } of records) {
            expect(
              git(target.repo, target.home, 'rev-parse', '--verify', ref),
            ).toBe(previousObject);
          }
        },
      );
      git(
        target.repo,
        target.home,
        'reflog',
        'expire',
        '--expire=now',
        '--all',
      );
      git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
      for (const { sessionId, previousObject } of records) {
        expect(
          git(target.repo, target.home, 'cat-file', '-t', previousObject),
        ).toBe('commit');
        await unanchorDetachedSnapshotCommit(target.repo, sessionId);
      }
    },
  );

  it('does not overwrite a newer anchor with an owed restoration', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-superseded-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const sessionId = 'aggregate-superseded';
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    const capturedCommit = async (label: string): Promise<string> => {
      const worktree = path.join(root, `detached-${label}`);
      git(target.repo, target.home, 'worktree', 'add', '--detach', worktree);
      fs.writeFileSync(path.join(worktree, `${label}.txt`), `${label}\n`);
      git(worktree, target.home, 'add', '.');
      git(worktree, target.home, 'commit', '-qm', label, '--no-verify');
      const commit = git(worktree, target.home, 'rev-parse', 'HEAD');
      git(target.repo, target.home, 'worktree', 'remove', '--force', worktree);
      expect(
        await anchorDetachedSnapshotCommit(target.repo, sessionId, commit),
      ).toBe(true);
      return commit;
    };

    const oldObject = await capturedCommit('old-base');
    anchorRestoreFailures.refs.add(ref);
    const deletionFailure = await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async () => {
        await unanchorDetachedSnapshotCommitWithRestore(
          target.repo,
          sessionId,
          () => !anchorRestoreFailures.deletedRefs.has(ref),
        );
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(deletionFailure).toBeInstanceOf(SnapshotAnchorRestoreError);
    expect(deletionFailure).toMatchObject({ ref, previousObject: oldObject });
    expect(anchorRestoreFailures.injectedAttempts).toEqual([ref]);
    expect(
      git(
        target.repo,
        target.home,
        'for-each-ref',
        '--format=%(objectname)',
        ref,
      ),
    ).toBe('');

    const newObject = await capturedCommit('new-base');
    expect(newObject).not.toBe(oldObject);
    const callback = vi.fn(async () => {});
    await withWorkspaceSnapshotConsumers(registry, target.repo, callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      newObject,
    );
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(git(target.repo, target.home, 'cat-file', '-t', newObject)).toBe(
      'commit',
    );
    expect(
      git(
        target.repo,
        target.home,
        'cat-file',
        '-p',
        `${newObject}:new-base.txt`,
      ),
    ).toBe('new-base');
  });

  it('accepts an anchor published between the restore check and CAS', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-cas-race-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const sessionId = 'aggregate-cas-race';
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    const capturedCommit = async (label: string): Promise<string> => {
      const worktree = path.join(root, `detached-${label}`);
      git(target.repo, target.home, 'worktree', 'add', '--detach', worktree);
      fs.writeFileSync(path.join(worktree, `${label}.txt`), `${label}\n`);
      git(worktree, target.home, 'add', '.');
      git(worktree, target.home, 'commit', '-qm', label, '--no-verify');
      const commit = git(worktree, target.home, 'rev-parse', 'HEAD');
      git(target.repo, target.home, 'worktree', 'remove', '--force', worktree);
      expect(
        await anchorDetachedSnapshotCommit(target.repo, sessionId, commit),
      ).toBe(true);
      return commit;
    };

    const oldObject = await capturedCommit('old-cas');
    anchorRestoreFailures.refs.add(ref);
    const deletionFailure = await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async () => {
        await unanchorDetachedSnapshotCommitWithRestore(
          target.repo,
          sessionId,
          () => !anchorRestoreFailures.deletedRefs.has(ref),
        );
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(deletionFailure).toMatchObject({ ref, previousObject: oldObject });
    expect(anchorRestoreFailures.injectedAttempts).toEqual([ref]);

    const newObject = await capturedCommit('new-cas');
    git(target.repo, target.home, 'update-ref', '-d', ref);
    anchorRestoreFailures.racingAnchor.set(ref, newObject);
    const callback = vi.fn(async () => {});
    await withWorkspaceSnapshotConsumers(registry, target.repo, callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      newObject,
    );
    const nextCallback = vi.fn(async () => {});
    await withWorkspaceSnapshotConsumers(registry, target.repo, nextCallback);
    expect(nextCallback).toHaveBeenCalledOnce();
    expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
      newObject,
    );
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(
      git(
        target.repo,
        target.home,
        'cat-file',
        '-p',
        `${newObject}:new-cas.txt`,
      ),
    ).toBe('new-cas');
  });

  it('drops an owed restore once its object has been pruned instead of wedging the repository', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-pruned-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const sessionId = 'aggregate-pruned';
    const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
    const worktree = path.join(root, 'detached-pruned');
    git(target.repo, target.home, 'worktree', 'add', '--detach', worktree);
    fs.writeFileSync(path.join(worktree, 'base.txt'), 'base\n');
    git(worktree, target.home, 'add', '.');
    git(worktree, target.home, 'commit', '-qm', 'pruned-base', '--no-verify');
    const oldObject = git(worktree, target.home, 'rev-parse', 'HEAD');
    git(target.repo, target.home, 'worktree', 'remove', '--force', worktree);
    expect(
      await anchorDetachedSnapshotCommit(target.repo, sessionId, oldObject),
    ).toBe(true);
    anchorRestoreFailures.refs.add(ref);
    const deletionFailure = await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async () => {
        await unanchorDetachedSnapshotCommitWithRestore(
          target.repo,
          sessionId,
          () => !anchorRestoreFailures.deletedRefs.has(ref),
        );
      },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(deletionFailure).toMatchObject({ ref, previousObject: oldObject });

    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    const missing = await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      vi.fn(),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(missing).toMatchObject({ ref, retryable: false });
    const callback = vi.fn(async () => {});
    await withWorkspaceSnapshotConsumers(registry, target.repo, callback);
    expect(callback).toHaveBeenCalledOnce();
    expect(
      git(
        target.repo,
        target.home,
        'for-each-ref',
        '--format=%(objectname)',
        ref,
      ),
    ).toBe('');
  });
});
