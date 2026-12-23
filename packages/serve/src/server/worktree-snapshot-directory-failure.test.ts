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
import * as snapshotService from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import * as anchorLock from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  markWorkspaceSnapshotConsumerHistoryUnavailable,
  prepareWorkspaceSnapshotRegistrationStore,
  readWorkspaceSnapshotConsumerHistoryCompleteness,
  runWithWorkspaceRuntimeStorage,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
  workspaceChatsDirs,
  type SnapshotConsumerOperation,
} from '../workspace-runtime-storage.js';
import { releaseDetachedSnapshotAnchorsIfUnused } from './worktree-snapshot-anchor-cleanup.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../support/test-utils/worktree-session-retention-fixtures.js';

const directoryProbe = vi.hoisted(() => ({
  directories: [] as string[],
  calls: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: ((...args: Parameters<typeof actual.readdir>) => {
      const directory = String(args[0]);
      if (
        directoryProbe.directories.some(
          (candidate) => path.resolve(candidate) === path.resolve(directory),
        )
      ) {
        directoryProbe.calls.push(path.resolve(directory));
      }
      return (actual.readdir as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
  };
});

describe('snapshot directory and store availability', () => {
  let root: string;

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('keeps a healthy sibling enumerable after another workspace directory is deleted', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-healthy-sibling-'));
    const healthy = makeRetentionRepo(root, 'healthy');
    const removed = makeRetentionRepo(root, 'removed');
    const registry = createWorkspaceRegistry([
      { ...healthy.runtime, primary: true },
      removed.runtime,
    ]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      healthy.runtime,
      undefined,
      () => undefined,
    );
    const store = prepareWorkspaceSnapshotRegistrationStore(registry);
    expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(true);

    fs.rmSync(removed.repo, { recursive: true, force: true });
    await withWorkspaceSnapshotConsumers(
      registry,
      healthy.repo,
      async (directories, canUnanchor, repositoryState) => {
        expect(repositoryState).toBe('git');
        expect(directories?.length).toBeGreaterThan(0);
        expect(canUnanchor()).toBe(true);
        expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(
          true,
        );
      },
    );
  });

  it('runs a mutation while preserving unknown history when the store is unavailable', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-store-failure-'));
    const { runtime } = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([
      {
        ...runtime,
        primary: true,
        env: {
          mode: 'runtime-overlay',
          overlayKeys: [],
          effectiveEnv: undefined,
        },
      },
    ]);
    let callbackCalls = 0;
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      registry.primary,
      undefined,
      () => {
        callbackCalls += 1;
      },
    );
    expect(callbackCalls).toBe(1);
    await withWorkspaceSnapshotConsumers(
      registry,
      registry.primary.workspaceCwd,
      async (directories, canUnanchor, repositoryState) => {
        expect(directories).toBeUndefined();
        expect(canUnanchor()).toBe(false);
        expect(repositoryState).toBe('unknown');
      },
    );
  });

  it('releases a deleted batch with one consumer operation and shared directory reads', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-batch-'));
    const target = makeRetentionRepo(root, 'primary');
    const first = await makeRetainedSession(target, {
      slug: 'batch-first',
      dirty: true,
    });
    const second = await makeRetainedSession(target, {
      slug: 'batch-second',
      dirty: true,
    });
    const snapshotFiles: string[] = [];
    for (const session of [first, second]) {
      const captured = await snapshotService.captureWorktreeSnapshot({
        worktreePath: session.worktreePath,
        snapshotDir: path.dirname(session.sidecarPath),
        meta: await snapshotService.buildWorktreeSnapshotMeta(
          session.worktreePath,
          {
            sessionId: session.id,
            slug: session.sidecar.slug,
            baseCommit: target.head,
          },
        ),
      });
      snapshotFiles.push(captured.snapshotPath, captured.metaPath);
      // No ownership sidecar means the normal batch cleanup fast path.
      fs.rmSync(session.sidecarPath);
      fs.rmSync(
        target.service.getWorktreeSessionPathForArchiveState(
          session.id,
          'archived',
        ),
        { force: true },
      );
    }
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const store = prepareWorkspaceSnapshotRegistrationStore(registry);
    expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(true);
    const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
      withWorkspaceSnapshotConsumers(
        registry,
        repoDir,
        async (directories, canUnanchor, state, resolve) => {
          expect(state).toBe('git');
          expect(directories).toBeDefined();
          expect(canUnanchor()).toBe(true);
          directoryProbe.directories = [chatsDir, archivedDir];
          try {
            return await operation(directories, canUnanchor, state, resolve);
          } finally {
            directoryProbe.directories = [];
          }
        },
      ),
    );
    const consumerSpy = vi.spyOn(
      coordinator,
      'withSharedAnchorSnapshotConsumers',
    );

    const chatsDir = path.dirname(first.sidecarPath);
    const archivedDir = path.dirname(
      target.service.getWorktreeSessionPathForArchiveState(
        first.id,
        'archived',
      ),
    );
    for (const session of [first, second]) {
      expect(
        fs
          .readdirSync(chatsDir)
          .filter(
            (entry) =>
              entry.startsWith(`${session.id}.`) &&
              entry.includes('.worktree-snapshot.'),
          ),
      ).toHaveLength(2);
      execFileSync(
        'git',
        [
          'update-ref',
          `refs/qwen-worktree-snapshots/${session.id}`,
          target.head,
        ],
        { cwd: target.repo },
      );
    }
    directoryProbe.calls = [];
    try {
      const result = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
        deleteDaemonSessions({
          sessionIds: [first.id, second.id],
          service: createWorkspaceRuntimeSessionService(target.runtime),
          bridge: {
            closeSession: async () => {},
            deleteSessionAttachments: async () => {},
          },
          coordinator,
          runtimeWorkspaceCwd: target.repo,
        }),
      );
      expect(result.errors).toEqual([]);
      expect(result.removed.sort()).toEqual([first.id, second.id].sort());
      expect(consumerSpy).toHaveBeenCalledOnce();
      for (const snapshotPath of snapshotFiles) {
        expect(fs.existsSync(snapshotPath)).toBe(false);
      }
      for (const directory of [chatsDir, archivedDir]) {
        expect(
          directoryProbe.calls.filter((dir) => dir === path.resolve(directory)),
        ).toHaveLength(1);
      }
      for (const session of [first, second]) {
        expect(
          execFileSync(
            'git',
            [
              'for-each-ref',
              '--format=%(objectname)',
              `refs/qwen-worktree-snapshots/${session.id}`,
            ],
            { cwd: target.repo, encoding: 'utf8' },
          ).trim(),
        ).toBe('');
      }
    } finally {
      directoryProbe.directories = [];
      directoryProbe.calls = [];
    }
  });

  it('marks history unknown when an existing repository has no Git executable', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-missing-git-history-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const store = prepareWorkspaceSnapshotRegistrationStore(registry);
    expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(true);
    const originalPath = process.env['PATH'];
    try {
      const emptyBin = path.join(root, 'empty-bin');
      fs.mkdirSync(emptyBin);
      process.env['PATH'] = emptyBin;
      let mutations = 0;
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => {
          mutations += 1;
        },
      );
      expect(mutations).toBe(1);
      expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(
        false,
      );
      await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        async (directories, canUnanchor, repositoryState) => {
          expect(directories).toBeUndefined();
          expect(canUnanchor()).toBe(false);
          expect(repositoryState).toBe('unknown');
        },
      );
    } finally {
      if (originalPath === undefined) delete process.env['PATH'];
      else process.env['PATH'] = originalPath;
    }
  });

  it('refreshes cached directory reads before retrying pending anchor cleanup', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-anchor-retry-freshness-'),
    );
    const target = makeRetentionRepo(root, 'primary');
    const chatsDir = path.join(root, 'chats');
    fs.mkdirSync(chatsDir, { recursive: true });
    const capturedId = 'retry-captured';
    const otherId = 'retry-other';
    for (const sessionId of [capturedId, otherId]) {
      execFileSync(
        'git',
        [
          'update-ref',
          `refs/qwen-worktree-snapshots/${sessionId}`,
          target.head,
        ],
        { cwd: target.repo },
      );
    }
    const session = await makeRetainedSession(target, {
      slug: 'retry-capture',
      dirty: true,
    });
    let attempts = 0;
    const preserve = vi.fn();
    directoryProbe.directories = [chatsDir];
    directoryProbe.calls = [];
    try {
      await releaseDetachedSnapshotAnchorsIfUnused({
        service: target.service,
        sessionIds: [capturedId, otherId],
        runtimeWorkspaceCwd: target.repo,
        withSnapshotConsumers: async <T>(
          _repoDir: string,
          operation: SnapshotConsumerOperation<T>,
        ): Promise<T> => {
          attempts += 1;
          return operation(
            [chatsDir, path.join(chatsDir, 'archive')],
            () => attempts > 1,
            'git',
            async () => {
              await snapshotService.captureWorktreeSnapshot({
                worktreePath: session.worktreePath,
                snapshotDir: chatsDir,
                meta: await snapshotService.buildWorktreeSnapshotMeta(
                  session.worktreePath,
                  {
                    sessionId: capturedId,
                    slug: session.sidecar.slug,
                    baseCommit: target.head,
                  },
                ),
              });
              return true;
            },
          );
        },
        logPreserve: preserve,
      });
      expect(attempts).toBe(2);
      expect(preserve).not.toHaveBeenCalled();
      expect(
        execFileSync(
          'git',
          [
            'for-each-ref',
            '--format=%(objectname)',
            `refs/qwen-worktree-snapshots/${capturedId}`,
          ],
          { cwd: target.repo, encoding: 'utf8' },
        ).trim(),
      ).toBe(target.head);
      expect(
        execFileSync(
          'git',
          [
            'for-each-ref',
            '--format=%(objectname)',
            `refs/qwen-worktree-snapshots/${otherId}`,
          ],
          { cwd: target.repo, encoding: 'utf8' },
        ).trim(),
      ).toBe('');
      expect(
        directoryProbe.calls.filter((dir) => dir === path.resolve(chatsDir)),
      ).toHaveLength(2);
    } finally {
      directoryProbe.directories = [];
      directoryProbe.calls = [];
    }
  });

  it.skipIf(process.platform === 'win32')(
    'coalesces repository-root aliases for one consumer operation',
    async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-alias-batch-'));
      const target = makeRetentionRepo(root, 'primary');
      const first = await makeRetainedSession(target, {
        slug: 'alias-first',
        dirty: true,
      });
      const second = await makeRetainedSession(target, {
        slug: 'alias-second',
        dirty: true,
      });
      const repoAlias = path.join(root, 'repository-alias');
      fs.symlinkSync(target.repo, repoAlias, 'dir');
      fs.writeFileSync(
        second.sidecarPath,
        JSON.stringify({
          ...second.sidecar,
          originalCwd: repoAlias,
        }),
      );
      const registry = createWorkspaceRegistry([target.runtime]);
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => undefined,
      );
      const controller = new SessionArchiveCoordinator();
      const consumerSpy = vi
        .spyOn(controller, 'withSharedAnchorSnapshotConsumers')
        .mockImplementation(async (repoDir, operation, resolvedRepoCommonDir) =>
          withWorkspaceSnapshotConsumers(
            registry,
            repoDir,
            async (directories, canUnanchor, state, resolve) => {
              expect(state).toBe('git');
              expect(directories).toBeDefined();
              expect(canUnanchor()).toBe(true);
              directoryProbe.directories = [chatsDir, archivedDir];
              try {
                return await operation(
                  directories,
                  canUnanchor,
                  state,
                  resolve,
                );
              } finally {
                directoryProbe.directories = [];
              }
            },
            resolvedRepoCommonDir,
          ),
        );
      const chatsDir = path.dirname(first.sidecarPath);
      const archivedDir = path.dirname(
        target.service.getWorktreeSessionPathForArchiveState(
          first.id,
          'archived',
        ),
      );
      for (const sessionId of [first.id, second.id]) {
        execFileSync(
          'git',
          [
            'update-ref',
            `refs/qwen-worktree-snapshots/${sessionId}`,
            target.head,
          ],
          { cwd: target.repo },
        );
      }
      directoryProbe.calls = [];
      try {
        const result = await runWithWorkspaceRuntimeStorage(
          target.runtime,
          () =>
            deleteDaemonSessions({
              sessionIds: [first.id, second.id],
              service: createWorkspaceRuntimeSessionService(target.runtime),
              bridge: {
                closeSession: async () => {},
                deleteSessionAttachments: async () => {},
                getSessionSummary: target.runtime.bridge.getSessionSummary,
              },
              coordinator: controller,
              runtimeWorkspaceCwd: target.repo,
            }),
        );
        expect(result.errors).toEqual([]);
        expect(result.removed.sort()).toEqual([first.id, second.id].sort());
        expect(consumerSpy).toHaveBeenCalledOnce();
        for (const directory of [chatsDir, archivedDir]) {
          expect(
            directoryProbe.calls.filter(
              (dir) => dir === path.resolve(directory),
            ),
          ).toHaveLength(1);
        }
        for (const session of [first, second]) {
          expect(
            fs
              .readdirSync(chatsDir)
              .filter(
                (entry) =>
                  entry.startsWith(`${session.id}.`) &&
                  entry.includes('.worktree-snapshot.'),
              ),
          ).toHaveLength(2);
        }
      } finally {
        directoryProbe.directories = [];
        directoryProbe.calls = [];
      }
    },
  );

  it('keeps a known non-Git workspace quiet even after history becomes unknown', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-non-git-unknown-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    markWorkspaceSnapshotConsumerHistoryUnavailable(registry);
    const preserve = vi.fn();
    const nonGitDir = path.join(root, 'ordinary-directory');
    fs.mkdirSync(nonGitDir);
    await releaseDetachedSnapshotAnchorsIfUnused({
      service: target.service,
      sessionIds: ['not-a-repository'],
      runtimeWorkspaceCwd: nonGitDir,
      withSnapshotConsumers: (repoDir, operation) =>
        withWorkspaceSnapshotConsumers(registry, repoDir, operation),
      logPreserve: preserve,
    });
    expect(preserve).not.toHaveBeenCalled();
  });

  it('silently completes a deleted-root mutation without poisoning other repositories', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-deleted-root-quiet-'));
    const target = makeRetentionRepo(root, 'primary');
    const healthy = makeRetentionRepo(root, 'healthy');
    const nonGitCwd = path.join(root, 'registered-non-git-sibling');
    fs.mkdirSync(nonGitCwd);
    const nonGitRuntime = {
      ...healthy.runtime,
      workspaceId: 'registered-non-git-sibling',
      workspaceCwd: nonGitCwd,
    };
    const registry = createWorkspaceRegistry([
      target.runtime,
      healthy.runtime,
      nonGitRuntime,
    ]);
    for (const runtime of [target.runtime, healthy.runtime]) {
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        runtime,
        undefined,
        () => undefined,
      );
    }
    fs.rmSync(target.repo, { recursive: true, force: true });
    expect(
      await readWorkspaceSnapshotConsumerHistoryCompleteness(
        registry,
        target.runtime.workspaceCwd,
      ),
    ).toBeUndefined();
    const mutation = vi.fn();
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      mutation,
    );
    expect(mutation).toHaveBeenCalledOnce();
    const store = prepareWorkspaceSnapshotRegistrationStore(registry);
    expect((await store?.readSnapshotConsumerHistory())?.complete).toBe(true);
    await withWorkspaceSnapshotConsumers(
      registry,
      healthy.repo,
      async (directories, canUnanchor, repositoryState) => {
        expect(repositoryState).toBe('git');
        expect(directories).toEqual(
          expect.arrayContaining([
            ...workspaceChatsDirs(target.runtime),
            ...workspaceChatsDirs(nonGitRuntime),
          ]),
        );
        expect(canUnanchor()).toBe(true);
      },
    );
    const preserve = vi.fn();
    await releaseDetachedSnapshotAnchorsIfUnused({
      service: target.service,
      sessionIds: ['deleted-workspace'],
      runtimeWorkspaceCwd: target.repo,
      withSnapshotConsumers: (repoDir, operation) =>
        withWorkspaceSnapshotConsumers(registry, repoDir, operation),
      logPreserve: preserve,
    });
    expect(preserve).not.toHaveBeenCalled();
  });

  it('fails closed when a grouped repository identity changes', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-identity-'));
    const original = makeRetentionRepo(root, 'original');
    const replacement = makeRetentionRepo(root, 'replacement');
    const expectedCommonDir = await anchorLock.worktreeSnapshotAnchorKey(
      original.repo,
    );
    const sessionId = 'repository-identity';
    for (const target of [original, replacement]) {
      execFileSync(
        'git',
        [
          'update-ref',
          `refs/qwen-worktree-snapshots/${sessionId}`,
          target.head,
        ],
        { cwd: target.repo },
      );
    }
    const preserve = vi.fn();
    let consumerCalls = 0;
    const consumers: Parameters<
      typeof releaseDetachedSnapshotAnchorsIfUnused
    >[0]['withSnapshotConsumers'] = async (_repoDir, operation) => {
      consumerCalls += 1;
      return operation(
        [],
        () => true,
        'git',
        () => Promise.resolve(false),
      );
    };
    await releaseDetachedSnapshotAnchorsIfUnused({
      service: original.service,
      sessionIds: [sessionId],
      runtimeWorkspaceCwd: replacement.repo,
      expectedRepoCommonDir: expectedCommonDir,
      withSnapshotConsumers: consumers,
      logPreserve: preserve,
    });
    expect(consumerCalls).toBe(0);
    expect(preserve).toHaveBeenCalledWith(
      sessionId,
      'snapshot repository identity changed',
      'snapshot anchor',
    );
    for (const target of [original, replacement]) {
      expect(
        execFileSync(
          'git',
          [
            'for-each-ref',
            '--format=%(objectname)',
            `refs/qwen-worktree-snapshots/${sessionId}`,
          ],
          { cwd: target.repo, encoding: 'utf8' },
        ).trim(),
      ).toBe(target.head);
    }
  });

  it('refuses release for an unresolved repository identity', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-unresolved-id-'));
    const original = makeRetentionRepo(root, 'original');
    const replacement = makeRetentionRepo(root, 'replacement');
    const sessionId = 'unresolved-identity';
    for (const target of [original, replacement]) {
      execFileSync(
        'git',
        [
          'update-ref',
          `refs/qwen-worktree-snapshots/${sessionId}`,
          target.head,
        ],
        { cwd: target.repo },
      );
    }
    const preserve = vi.fn();
    let consumerCalls = 0;
    const consumers: Parameters<
      typeof releaseDetachedSnapshotAnchorsIfUnused
    >[0]['withSnapshotConsumers'] = async (_repoDir, operation) => {
      consumerCalls += 1;
      return operation(
        [],
        () => true,
        'git',
        () => Promise.resolve(false),
      );
    };
    await releaseDetachedSnapshotAnchorsIfUnused({
      service: original.service,
      sessionIds: [sessionId],
      runtimeWorkspaceCwd: replacement.repo,
      repositoryIdentityUnresolved: true,
      withSnapshotConsumers: consumers,
      logPreserve: preserve,
    });
    expect(consumerCalls).toBe(0);
    expect(preserve).toHaveBeenCalledWith(
      sessionId,
      'snapshot repository identity could not be confirmed',
      'snapshot anchor',
    );
    for (const target of [original, replacement]) {
      expect(
        execFileSync(
          'git',
          [
            'for-each-ref',
            '--format=%(objectname)',
            `refs/qwen-worktree-snapshots/${sessionId}`,
          ],
          { cwd: target.repo, encoding: 'utf8' },
        ).trim(),
      ).toBe(target.head);
    }
  });
});
