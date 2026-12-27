/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  acquireWorkspaceSnapshotConsumerIntent,
  retainWorkspaceSnapshotConsumerIntent,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { worktreeSnapshotAnchorKey } from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import { unanchorDetachedSnapshotCommitWithRestore } from '@qwen-code/qwen-code-core/services/worktree-snapshot-prune.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  deleteDaemonSessions,
  SessionArchiveCoordinator,
} from './session-archive.js';
import {
  createApp,
  createRemovalController,
} from '../routes/workspace-management-test-fixtures.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import { makeRetentionRepo } from '../support/test-utils/worktree-session-retention-fixtures.js';

const keyProbe = vi.hoisted(() => ({
  path: undefined as string | undefined,
  wait: undefined as Promise<void> | undefined,
  reached: undefined as (() => void) | undefined,
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js')
      >();
    return {
      ...actual,
      worktreeSnapshotAnchorKey: async (repoDir: string) => {
        if (repoDir === keyProbe.path) {
          keyProbe.reached?.();
          await keyProbe.wait;
        }
        return actual.worktreeSnapshotAnchorKey(repoDir);
      },
    };
  },
);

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
    stdio: 'pipe',
  }).trim();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function snapshotRef(sessionId: string): string {
  return `refs/qwen-worktree-snapshots/${sessionId}`;
}

function readRef(repo: string, home: string, sessionId: string): string {
  return git(
    repo,
    home,
    'for-each-ref',
    '--format=%(objectname)',
    snapshotRef(sessionId),
  );
}

function createAnchor(
  target: ReturnType<typeof makeRetentionRepo>,
  sessionId: string,
): string {
  git(
    target.repo,
    target.home,
    'commit',
    '--allow-empty',
    '-qm',
    'base',
    '--no-verify',
  );
  const base = git(target.repo, target.home, 'rev-parse', 'HEAD');
  git(target.repo, target.home, 'update-ref', snapshotRef(sessionId), base);
  git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
  expect(readRef(target.repo, target.home, sessionId)).toBe(base);
  return base;
}

function writeSession(
  target: ReturnType<typeof makeRetentionRepo>,
  sessionId: string,
): void {
  const file = target.service.getSessionTranscriptPath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      uuid: 'record-1',
      parentUuid: null,
      sessionId,
      timestamp: '2024-01-01T00:00:00.000Z',
      type: 'user',
      message: { role: 'user', parts: [{ text: 'hello' }] },
      cwd: target.repo,
      version: '1.0.0',
    })}\n`,
  );
}

describe('workspace snapshot registration intents', () => {
  const test = it.skipIf(process.platform === 'win32');
  let root = '';

  afterEach(() => {
    keyProbe.path = undefined;
    keyProbe.wait = undefined;
    keyProbe.reached = undefined;
    vi.restoreAllMocks();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test('does not let a known unrelated registration prevent unanchoring', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-known-intent-'));
    const target = makeRetentionRepo(root, 'known-primary');
    const other = makeRetentionRepo(root, 'known-other');
    const sessionId = 'known-unrelated';
    const base = createAnchor(target, sessionId);
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    const insideOther = deferred();
    const finishOther = deferred();
    const otherRegistration = withWorkspaceSnapshotConsumerMutation(
      registry,
      other.runtime,
      undefined,
      async () => {
        insideOther.resolve();
        await finishOther.promise;
        registry.add(other.runtime);
      },
    );
    otherRegistration.catch(() => {});
    await insideOther.promise;

    await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async (_directories, canUnanchor) => {
        await unanchorDetachedSnapshotCommitWithRestore(
          target.repo,
          sessionId,
          canUnanchor,
        );
      },
    );
    finishOther.resolve();
    await otherRegistration;

    expect(readRef(target.repo, target.home, sessionId)).toBe('');
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(() =>
      git(target.repo, target.home, 'cat-file', '-e', base),
    ).toThrow();
    expect(registry.getEntryByWorkspaceCwd(other.repo)?.state).toBe('active');
  });

  test('retries unanchoring once an unrelated unassigned intent resolves', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-unassigned-intent-'));
    const target = makeRetentionRepo(root, 'unknown-primary');
    const other = makeRetentionRepo(root, 'unknown-other');
    const sessionId = 'unassigned-unrelated';
    const base = createAnchor(target, sessionId);
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const probeReached = deferred();
    let resumeProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      resumeProbe = resolve;
    });
    keyProbe.path = other.repo;
    keyProbe.wait = probeGate;
    keyProbe.reached = probeReached.resolve;
    const pendingRelease = acquireWorkspaceSnapshotConsumerIntent(
      registry,
      other.repo,
    );
    await probeReached.promise;

    const unresolvedCallback = deferred();
    let completed = false;
    const cleanup = (async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        completed = await withWorkspaceSnapshotConsumers(
          registry,
          target.repo,
          async (_directories, canUnanchor, _state, resolveUnassigned) => {
            if (!canUnanchor()) {
              unresolvedCallback.resolve();
              expect(await resolveUnassigned?.()).toBe(true);
              return false;
            }
            await unanchorDetachedSnapshotCommitWithRestore(
              target.repo,
              sessionId,
              canUnanchor,
            );
            return true;
          },
        );
        if (completed) break;
      }
      expect(completed).toBe(true);
    })();
    await unresolvedCallback.promise;
    resumeProbe();
    const release = await pendingRelease;
    try {
      await cleanup;
      release();
    } finally {
      resumeProbe();
    }

    expect(readRef(target.repo, target.home, sessionId)).toBe('');
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(() =>
      git(target.repo, target.home, 'cat-file', '-e', base),
    ).toThrow();
  });

  test('retains an anchor through the publication-validation wait', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-registration-intent-'));
    const target = makeRetentionRepo(root, 'register-primary');
    const linkedWorkspace = path.join(root, 'other-linked-workspace');
    git(
      target.repo,
      target.home,
      'worktree',
      'add',
      '--detach',
      linkedWorkspace,
    );
    const sessionId = '72cbd081-017f-4e38-9c21-bbde38a6a967';
    const base = createAnchor(target, sessionId);
    writeSession(target, sessionId);
    await expect(target.service.getSessionLocation(sessionId)).resolves.toBe(
      'active',
    );
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    const candidateRuntime: WorkspaceRuntime = {
      ...target.runtime,
      primary: false,
      workspaceId: 'registered-other',
      workspaceCwd: linkedWorkspace,
      sessionRuntimeBaseDir: path.join(root, 'candidate-runtime'),
    };
    const validationReached = deferred();
    const resumeValidation = deferred();

    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn(async () => candidateRuntime),
      validateWorkspaceRuntimeForPublication: vi.fn(async () => {
        validationReached.resolve();
        await resumeValidation.promise;
        return candidateRuntime;
      }),
    });
    const registration = request(app)
      .post('/workspaces')
      .send({ cwd: linkedWorkspace })
      .timeout({ deadline: 5000 });
    try {
      await Promise.race([
        validationReached.promise,
        registration.then((result) => {
          throw new Error(
            `Registration settled before validation: ${result.status} ${JSON.stringify(result.body)}`,
          );
        }),
      ]);

      await expect(
        deleteDaemonSessions({
          sessionIds: [sessionId],
          service: target.service,
          bridge: {
            closeSession: async () => {},
            deleteSessionAttachments: async () => {},
          },
          coordinator: new SessionArchiveCoordinator((repo, operation) =>
            withWorkspaceSnapshotConsumers(registry, repo, operation),
          ),
          runtimeWorkspaceCwd: target.repo,
        }),
      ).resolves.toMatchObject({ removed: [sessionId] });
      expect(readRef(target.repo, target.home, sessionId)).toBe(base);
      git(
        target.repo,
        target.home,
        'reflog',
        'expire',
        '--expire=now',
        '--all',
      );
      git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
      expect(() =>
        git(target.repo, target.home, 'cat-file', '-e', base),
      ).not.toThrow();

      resumeValidation.resolve();
      const result = await registration;
      expect(result.status).toBe(201);
      expect(registry.getEntryByWorkspaceCwd(linkedWorkspace)?.state).toBe(
        'active',
      );
      expect(readRef(target.repo, target.home, sessionId)).toBe(base);
    } finally {
      resumeValidation.resolve();
      await Promise.allSettled([registration]);
    }
  });

  test('releases intents and operation bookkeeping when registration probing fails', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-intent-failure-'));
    const target = makeRetentionRepo(root, 'failure-primary');
    const candidate = makeRetentionRepo(root, 'failed-workspace');
    const candidateCwd = candidate.repo;
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const candidateRuntime: WorkspaceRuntime = {
      ...target.runtime,
      primary: false,
      workspaceId: 'retry-after-probe-failure',
      workspaceCwd: candidateCwd,
      sessionRuntimeBaseDir: path.join(root, 'retry-runtime'),
    };
    const createWorkspaceRuntime = vi.fn(async () => candidateRuntime);
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime,
    });
    const configPath = path.join(candidateCwd, '.git', 'config');
    const validConfig = fs.readFileSync(configPath, 'utf8');
    fs.appendFileSync(configPath, '[broken\n');
    await expect(
      acquireWorkspaceSnapshotConsumerIntent(registry, candidateCwd),
    ).rejects.toThrow(/bad config/);
    await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async (_directories, canUnanchor) => {
        expect(canUnanchor()).toBe(true);
      },
    );

    const first = await request(app)
      .post('/workspaces')
      .send({ cwd: candidateCwd })
      .timeout({ deadline: 5000 });
    expect(first.status).toBe(500);
    expect(createWorkspaceRuntime).not.toHaveBeenCalled();
    fs.writeFileSync(configPath, validConfig);

    const retry = await request(app)
      .post('/workspaces')
      .send({ cwd: candidateCwd })
      .timeout({ deadline: 5000 });
    expect(retry.status).toBe(201);
    expect(createWorkspaceRuntime).toHaveBeenCalledOnce();
    expect(registry.getEntryByWorkspaceCwd(candidateCwd)?.state).toBe('active');
  });

  test('holds an unresolved intent through a transient missing-Git probe', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-intent-missing-git-'));
    const target = makeRetentionRepo(root, 'transient-primary');
    const candidate = makeRetentionRepo(root, 'transient-workspace');
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const candidateRuntime: WorkspaceRuntime = {
      ...target.runtime,
      primary: false,
      workspaceId: 'transient-missing-git',
      workspaceCwd: candidate.repo,
      sessionRuntimeBaseDir: path.join(root, 'transient-runtime'),
    };
    const validationReached = deferred();
    const resumeValidation = deferred();
    const { app } = createApp({
      workspaceRegistry: registry,
      createWorkspaceRuntime: vi.fn(async () => candidateRuntime),
      validateWorkspaceRuntimeForPublication: vi.fn(async () => {
        validationReached.resolve();
        await resumeValidation.promise;
        return candidateRuntime;
      }),
    });
    const originalPath = process.env['PATH'];
    const missingGitPath = path.join(root, 'without-git');
    fs.mkdirSync(missingGitPath);
    let registration: Promise<unknown> | undefined;
    try {
      process.env['PATH'] = missingGitPath;
      registration = request(app)
        .post('/workspaces')
        .send({ cwd: candidate.repo })
        .timeout({ deadline: 5000 });
      await Promise.race([
        validationReached.promise,
        registration.then((response) => {
          throw new Error(
            `Registration settled before validation: ${JSON.stringify(response)}`,
          );
        }),
      ]);
      process.env['PATH'] = originalPath;
      await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        async (_directories, canUnanchor) => {
          expect(canUnanchor()).toBe(false);
        },
      );
      resumeValidation.resolve();
      await expect(registration).resolves.toMatchObject({ status: 201 });
      await withWorkspaceSnapshotConsumers(
        registry,
        target.repo,
        async (_directories, canUnanchor) => {
          expect(canUnanchor()).toBe(true);
        },
      );
    } finally {
      if (originalPath === undefined) {
        delete process.env['PATH'];
      } else {
        process.env['PATH'] = originalPath;
      }
      resumeValidation.resolve();
      if (registration) await Promise.allSettled([registration]);
    }
  });

  test('retains failed registration intent only for its own repository', async () => {
    root = fs.mkdtempSync(
      path.join(os.tmpdir(), 'qwen-registration-persist-failure-'),
    );
    const target = makeRetentionRepo(root, 'persist-failure-primary');
    const sessionId = '650e8400-e29b-41d4-a716-4466554400e4';
    const base = createAnchor(target, sessionId);
    writeSession(target, sessionId);
    const registry = createWorkspaceRegistry([
      { ...target.runtime, primary: true },
    ]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const linkedWorkspace = path.join(root, 'unregistered-linked');
    git(
      target.repo,
      target.home,
      'worktree',
      'add',
      '--detach',
      linkedWorkspace,
    );
    const linkedStorage = path.join(root, 'unregistered-linked-storage');
    const linkedService = new SessionService(linkedWorkspace, {
      runtimeBaseDir: linkedStorage,
    });
    const candidateRuntime: WorkspaceRuntime = {
      ...target.runtime,
      primary: false,
      workspaceId: 'unregistered-linked',
      workspaceCwd: linkedWorkspace,
      sessionRuntimeBaseDir: linkedStorage,
    };
    writeSession(
      { ...target, repo: linkedWorkspace, service: linkedService },
      sessionId,
    );
    const legacyDir = path.dirname(
      linkedService.getWorktreeSessionPathForArchiveState(sessionId, 'active'),
    );
    const legacyMeta = path.join(
      legacyDir,
      `${sessionId}.older.worktree-snapshot.json`,
    );
    const legacyTar = path.join(
      legacyDir,
      `${sessionId}.older.worktree-snapshot.tar.gz`,
    );
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(root, 'legacy-payload.txt'), 'still needed\n');
    execFileSync('tar', ['-czf', legacyTar, '-C', root, 'legacy-payload.txt']);
    fs.writeFileSync(
      legacyMeta,
      `${JSON.stringify({
        version: 3,
        sessionId,
        baseCommit: base,
        headCommit: base,
        dirty: { tracked: 0, untracked: 1, deleted: [] },
      })}\n`,
      { mode: 0o600 },
    );
    const registrationStore = new WorkspaceRegistrationStore(
      target.repo,
      path.join(target.home, '.qwen'),
    );
    expect(
      (await registrationStore.readSnapshotConsumerHistory()).directories.some(
        (entry) => entry.activeDir === legacyDir,
      ),
    ).toBe(false);
    const persistSpy = vi
      .spyOn(WorkspaceRegistrationStore.prototype, 'add')
      .mockRejectedValue(new Error('registration store write refused'));
    const { app } = createApp({
      workspaceRegistry: registry,
      workspaceRegistrationStore: registrationStore,
      createWorkspaceRuntime: vi.fn(async () => candidateRuntime),
      runtimeRemoval: createRemovalController(),
    });

    const failedRegistration = await request(app)
      .post('/workspaces')
      .send({ cwd: linkedWorkspace, persist: true });
    expect(failedRegistration.status).toBe(500);
    expect(
      (await registrationStore.readSnapshotConsumerHistory()).complete,
    ).toBe(true);

    await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async (directories, canUnanchor) => {
        expect(directories).not.toContain(legacyDir);
        expect(canUnanchor()).toBe(false);
      },
    );
    await expect(
      deleteDaemonSessions({
        sessionIds: [sessionId],
        service: target.service,
        bridge: {
          closeSession: async () => undefined,
          deleteSessionAttachments: async () => undefined,
        },
        coordinator: new SessionArchiveCoordinator((repo, operation) =>
          withWorkspaceSnapshotConsumers(registry, repo, operation),
        ),
        runtimeWorkspaceCwd: target.repo,
      }),
    ).resolves.toMatchObject({ removed: [sessionId] });
    expect(readRef(target.repo, target.home, sessionId)).toBe(base);
    expect(
      (await registrationStore.readSnapshotConsumerHistory()).complete,
    ).toBe(true);
    expect(fs.statSync(legacyMeta).isFile()).toBe(true);
    expect(fs.statSync(legacyTar).isFile()).toBe(true);

    const other = makeRetentionRepo(root, 'independent-other');
    const otherSessionId = '650e8400-e29b-41d4-a716-4466554400e5';
    createAnchor(other, otherSessionId);
    writeSession(other, otherSessionId);
    await expect(
      deleteDaemonSessions({
        sessionIds: [otherSessionId],
        service: other.service,
        bridge: {
          closeSession: async () => undefined,
          deleteSessionAttachments: async () => undefined,
        },
        coordinator: new SessionArchiveCoordinator((repo, operation) =>
          withWorkspaceSnapshotConsumers(registry, repo, operation),
        ),
        runtimeWorkspaceCwd: other.repo,
      }),
    ).resolves.toMatchObject({ removed: [otherSessionId] });
    expect(readRef(other.repo, other.home, otherSessionId)).toBe('');

    persistSpy.mockRestore();
    const retry = await request(app)
      .post('/workspaces')
      .send({ cwd: linkedWorkspace, persist: true });
    expect(retry.status).toBe(201);
    const history = await registrationStore.readSnapshotConsumerHistory();
    expect(history.complete).toBe(true);
    expect(
      history.directories.some((entry) => entry.activeDir === legacyDir),
    ).toBe(true);
    await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async (directories, canUnanchor) => {
        expect(directories).toContain(legacyDir);
        expect(canUnanchor()).toBe(true);
      },
    );
    git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
    git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
    expect(readRef(target.repo, target.home, sessionId)).toBe(base);
  });

  it('releases a retained registration intent when directory recording fails after publication', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-register-release-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    const release = vi.fn();
    const retained = Object.assign(release, {
      repoCommonDir: await worktreeSnapshotAnchorKey(target.repo),
    });
    const oldRepoRelease = vi.fn();
    expect(
      retainWorkspaceSnapshotConsumerIntent(
        registry,
        target.repo,
        Object.assign(oldRepoRelease, {
          repoCommonDir: '/previous/repository/common-dir',
        }),
      ),
    ).toBe(true);
    expect(
      retainWorkspaceSnapshotConsumerIntent(registry, target.repo, retained),
    ).toBe(true);
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'recordSnapshotConsumerDirectories',
    ).mockRejectedValueOnce(new Error('injected recording failure'));
    const publish = vi.fn();
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      publish,
      { registration: true },
    );
    expect(publish).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(oldRepoRelease).toHaveBeenCalledOnce();
  });

  it('releases a retained registration intent when publication throws', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-register-publish-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    const release = vi.fn();
    const retained = Object.assign(release, {
      repoCommonDir: await worktreeSnapshotAnchorKey(target.repo),
    });
    expect(
      retainWorkspaceSnapshotConsumerIntent(registry, target.repo, retained),
    ).toBe(true);
    await expect(
      withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => {
          throw new Error('injected publication failure');
        },
        { registration: true },
      ),
    ).rejects.toThrow('injected publication failure');
    expect(release).toHaveBeenCalledOnce();
  });

  it('does not invalidate history when a non-Git registration fails persistence', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-non-git-retain-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
    const nonGit = path.join(root, 'non-git-workspace');
    fs.mkdirSync(nonGit);
    const intent = await acquireWorkspaceSnapshotConsumerIntent(
      registry,
      nonGit,
    );
    try {
      expect(
        retainWorkspaceSnapshotConsumerIntent(registry, nonGit, intent),
      ).toBe(false);
    } finally {
      intent();
    }
    await withWorkspaceSnapshotConsumers(
      registry,
      target.repo,
      async (directories, canUnanchor, repositoryState) => {
        expect(repositoryState).toBe('git');
        expect(directories?.length).toBeGreaterThan(0);
        expect(canUnanchor()).toBe(true);
      },
    );
  });
});
