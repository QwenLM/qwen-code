/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  anchorDetachedSnapshotCommit,
  buildWorktreeSnapshotMeta,
  captureWorktreeSnapshot,
  restoreWorktreeSnapshot,
  selectWorktreeSnapshot,
  verifyRestoredWorktreeSnapshot,
} from '@qwen-code/qwen-code-core/services/worktree-snapshot-service.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  createWorkspaceRuntimeSessionService,
  runWithWorkspaceRuntimeStorage,
  workspaceChatsDirs,
  withWorkspaceSnapshotConsumerMutation,
  withWorkspaceSnapshotConsumers,
} from '../workspace-runtime-storage.js';
import { worktreeSnapshotAnchorKey } from '@qwen-code/qwen-code-core/services/worktree-snapshot-anchor-lock.js';
import { createWorkspaceTrustReconciler } from '../workspace-trust-reconciler.js';
import type { DaemonTrustPolicySnapshot } from '../../config/daemon-trust-policy.js';
import { TrustLevel } from '../../config/trustedFolders.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  SessionArchiveCoordinator,
  deleteDaemonSessions,
} from './session-archive.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';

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

const inFlightRegistration = vi.hoisted(() => ({
  registry: undefined as WorkspaceRegistry | undefined,
  runtime: undefined as WorkspaceRuntime | undefined,
  repo: undefined as string | undefined,
  home: undefined as string | undefined,
  expectedSha: undefined as string | undefined,
  registration: undefined as Promise<void> | undefined,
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
        const pending = actual.runGit(repoDir, args);
        const { registry, runtime, repo, home, expectedSha } =
          inFlightRegistration;
        if (
          args.includes('update-ref') &&
          args.includes('-d') &&
          registry &&
          runtime &&
          repo &&
          home &&
          expectedSha
        ) {
          const ref = args.at(-1);
          if (!ref?.startsWith('refs/qwen-worktree-snapshots/')) {
            throw new Error('Expected a snapshot ref deletion');
          }
          // Git deletion is in flight while this registration starts.
          inFlightRegistration.registration =
            withWorkspaceSnapshotConsumerMutation(
              registry,
              runtime,
              undefined,
              () => {
                expect(git(repo, home, 'rev-parse', '--verify', ref)).toBe(
                  expectedSha,
                );
                registry.add(runtime);
              },
            );
          inFlightRegistration.registration.catch(() => {});
        }
        return pending;
      },
    };
  },
);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function setupConsumer(root: string, prefix: string) {
  const target = makeRetentionRepo(root, 'primary');
  fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
  git(target.repo, target.home, 'add', 'orphaned-base.txt');
  git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
  target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
  const slug = `${prefix}-legacy`;
  const session = await makeRetainedSession(target, { slug, dirty: true });
  const otherWorkspace = path.join(root, 'other-linked-workspace');
  git(
    target.repo,
    target.home,
    'worktree',
    'add',
    '--detach',
    otherWorkspace,
    'HEAD~1',
  );
  const otherRuntime = {
    ...target.runtime,
    workspaceId: 'other-snapshot-runtime',
    workspaceCwd: otherWorkspace,
    primary: false,
    sessionRuntimeBaseDir: path.join(root, 'other-runtime-storage'),
  };
  const otherService = createWorkspaceRuntimeSessionService(otherRuntime);
  const snapshotDir = path.dirname(
    otherService.getWorktreeSessionPathForArchiveState(session.id, 'active'),
  );
  const captured = await captureWorktreeSnapshot({
    worktreePath: session.worktreePath,
    snapshotDir,
    meta: await buildWorktreeSnapshotMeta(session.worktreePath, {
      sessionId: session.id,
      slug,
      baseCommit: target.head,
    }),
  });
  for (const property of ['snapshotPath', 'metaPath'] as const) {
    const renamed = captured[property].replace(
      /\.\d+\.\d+\.worktree-snapshot\./,
      '.older.worktree-snapshot.',
    );
    expect(renamed).not.toBe(captured[property]);
    fs.renameSync(captured[property], renamed);
    captured[property] = renamed;
  }
  fs.rmSync(session.sidecarPath);
  git(
    target.repo,
    target.home,
    'worktree',
    'remove',
    '--force',
    session.worktreePath,
  );
  git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
  expect(
    await anchorDetachedSnapshotCommit(target.repo, session.id, target.head),
  ).toBe(true);
  return {
    target,
    session,
    otherRuntime,
    snapshotDir,
    slug,
    ref: `refs/qwen-worktree-snapshots/${session.id}`,
  };
}

async function expectRestorableSnapshot(fixture: {
  target: ReturnType<typeof makeRetentionRepo>;
  session: { id: string };
  snapshotDir: string;
  slug: string;
  ref: string;
}): Promise<void> {
  const { target, snapshotDir, session, slug, ref } = fixture;
  expect(git(target.repo, target.home, 'rev-parse', '--verify', ref)).toBe(
    target.head,
  );
  git(target.repo, target.home, 'reflog', 'expire', '--expire=now', '--all');
  git(target.repo, target.home, 'gc', '--aggressive', '--prune=now');
  expect(git(target.repo, target.home, 'cat-file', '-t', target.head)).toBe(
    'commit',
  );
  const selected = await selectWorktreeSnapshot({
    directory: snapshotDir,
    sessionId: session.id,
    slug,
  });
  expect(selected).toBeDefined();
  const restored = path.join(path.dirname(target.home), 'restored');
  git(
    target.repo,
    target.home,
    'worktree',
    'add',
    '--detach',
    restored,
    selected!.meta.headCommit,
  );
  await restoreWorktreeSnapshot(
    selected!.snapshotPath,
    restored,
    selected!.meta,
  );
  expect(fs.readFileSync(path.join(restored, 'tracked.txt'), 'utf8')).toBe(
    `dirty-${slug}\n`,
  );
  expect(fs.existsSync(path.join(restored, 'delete-me.txt'))).toBe(false);
  expect(fs.readFileSync(path.join(restored, 'untracked.bin'))).toEqual(
    Buffer.from([0, 1, 2, 255]),
  );
  expect(
    await verifyRestoredWorktreeSnapshot({
      worktreePath: restored,
      snapshotPath: selected!.snapshotPath,
      meta: selected!.meta,
    }),
  ).toBe(true);
}

async function deletePrimarySession(
  fixture: Awaited<ReturnType<typeof setupConsumer>>,
  registry: ReturnType<typeof createWorkspaceRegistry>,
) {
  const { target, session } = fixture;
  const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
    withWorkspaceSnapshotConsumers(registry, repoDir, operation),
  );
  return runWithWorkspaceRuntimeStorage(target.runtime, () =>
    deleteDaemonSessions({
      sessionIds: [session.id],
      service: target.service,
      bridge: {
        closeSession: async () => {},
        deleteSessionAttachments: async () => {},
      },
      coordinator,
      runtimeWorkspaceCwd: target.repo,
    }),
  );
}

describe('snapshot anchors over workspace registration history', () => {
  let root: string;

  afterEach(() => {
    inFlightRegistration.registry = undefined;
    inFlightRegistration.runtime = undefined;
    inFlightRegistration.registration = undefined;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('retains a removed workspace whose persisted snapshots are later restored', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-history-'));
    const fixture = await setupConsumer(root, 'removed-workspace');
    const { target, otherRuntime, session, snapshotDir } = fixture;
    const registry = createWorkspaceRegistry([target.runtime]);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      otherRuntime,
      undefined,
      () => registry.add(otherRuntime),
    );
    expect(registry.beginDrain(otherRuntime)).toBe(true);
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      otherRuntime,
      undefined,
      () => registry.completeDrain(otherRuntime),
    );
    expect(
      registry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd),
    ).toBeUndefined();

    const restartedRegistry = createWorkspaceRegistry([target.runtime]);
    expect(
      (
        await new WorkspaceRegistrationStore(
          target.repo,
          path.join(target.home, '.qwen'),
        ).readSnapshotConsumerHistory()
      ).directories,
    ).toContainEqual(
      expect.objectContaining({
        activeDir: snapshotDir,
        archivedDir: path.join(snapshotDir, 'archive'),
      }),
    );
    expect(
      (await deletePrimarySession(fixture, restartedRegistry)).removed,
    ).toEqual([session.id]);

    const reactivatedRuntime = {
      ...otherRuntime,
      generationGuard: createWorkspaceGenerationGuard(),
    };
    await withWorkspaceSnapshotConsumerMutation(
      restartedRegistry,
      reactivatedRuntime,
      undefined,
      () => restartedRegistry.add(reactivatedRuntime),
    );
    expect(
      restartedRegistry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd)
        ?.state,
    ).toBe('active');
    await expectRestorableSnapshot(fixture);
  });

  it('does not discard an anchor while another runtime is registering', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-register-'));
    const fixture = await setupConsumer(root, 'registering-runtime');
    const { target, otherRuntime, session } = fixture;
    const registry = createWorkspaceRegistry([target.runtime]);
    const readStarted = deferred();
    const resumeRead = deferred();
    const originalRead =
      WorkspaceRegistrationStore.prototype.readSnapshotConsumerHistory;
    vi.spyOn(
      WorkspaceRegistrationStore.prototype,
      'readSnapshotConsumerHistory',
    ).mockImplementation(async function (this: WorkspaceRegistrationStore) {
      const history = await originalRead.call(this);
      readStarted.resolve();
      await resumeRead.promise;
      return history;
    });

    const deletion = deletePrimarySession(fixture, registry);
    await readStarted.promise;
    const registration = withWorkspaceSnapshotConsumerMutation(
      registry,
      otherRuntime,
      undefined,
      () => registry.add(otherRuntime),
    );
    try {
      expect(
        registry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd),
      ).toBeUndefined();
    } finally {
      resumeRead.resolve();
    }
    expect((await deletion).removed).toEqual([session.id]);
    await registration;
    expect(
      registry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd)?.state,
    ).toBe('active');
    await expectRestorableSnapshot(fixture);
  });

  it('restores a pre-existing ref when registration begins during Git deletion', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-late-register-'));
    const fixture = await setupConsumer(root, 'late-registration');
    const { target, otherRuntime, session } = fixture;
    const registry = createWorkspaceRegistry([target.runtime]);
    inFlightRegistration.registry = registry;
    inFlightRegistration.runtime = otherRuntime;
    inFlightRegistration.repo = target.repo;
    inFlightRegistration.home = target.home;
    inFlightRegistration.expectedSha = target.head;

    expect((await deletePrimarySession(fixture, registry)).removed).toEqual([
      session.id,
    ]);
    expect(inFlightRegistration.registration).toBeDefined();
    await inFlightRegistration.registration;
    expect(
      registry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd)?.state,
    ).toBe('active');
    await expectRestorableSnapshot(fixture);
  });

  it('retains initial consumer directories when the first replacement build fails', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-primary-first-fail-'));
    const fixture = await setupConsumer(root, 'first-failure');
    const { target, session } = fixture;
    const initialRuntime = {
      ...target.runtime,
      sessionRuntimeBaseDir: path.resolve(fixture.snapshotDir, '../../..'),
    };
    const initialDir = workspaceChatsDirs(initialRuntime)[0];
    fs.mkdirSync(initialDir, { recursive: true });
    for (const entry of fs.readdirSync(fixture.snapshotDir)) {
      fs.copyFileSync(
        path.join(fixture.snapshotDir, entry),
        path.join(initialDir, entry),
      );
    }
    fixture.snapshotDir = initialDir;
    expect(workspaceChatsDirs(initialRuntime)[0]).toBe(fixture.snapshotDir);
    const registry = createWorkspaceRegistry([initialRuntime]);
    const snapshot: DaemonTrustPolicySnapshot = {
      revision: 'first-build-failure',
      folderTrustEnabled: true,
      ideTrust: undefined,
      trustedFolders: { [target.repo]: TrustLevel.DO_NOT_TRUST },
    };
    let buildCalls = 0;
    const reconciler = createWorkspaceTrustReconciler({
      registry,
      readLatestSnapshot: async () => snapshot,
      buildRuntime: async ({ trusted, generationGuard }) => {
        buildCalls += 1;
        if (buildCalls === 1) throw new Error('first build failed');
        return {
          ...initialRuntime,
          trusted,
          sessionRuntimeBaseDir: path.join(root, 'new-primary-storage'),
          generationGuard,
        };
      },
      drainRuntime: async () => undefined,
      disposeRuntime: async () => undefined,
    });
    await reconciler.reconcile(snapshot);
    expect(registry.primaryEntry.state).toBe('blocked');
    expect(registry.primaryEntry.current).toBeUndefined();
    await reconciler.reconcile(snapshot);
    expect(registry.primaryEntry.state).toBe('active');
    expect(buildCalls).toBe(2);

    const replacementRuntime = registry.primary;
    expect(replacementRuntime.sessionRuntimeBaseDir).not.toBe(
      initialRuntime.sessionRuntimeBaseDir,
    );
    const replacementService =
      createWorkspaceRuntimeSessionService(replacementRuntime);
    const transcript = path.join(
      path.dirname(
        replacementService.getWorktreeSessionPathForArchiveState(
          session.id,
          'active',
        ),
      ),
      `${session.id}.jsonl`,
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(
      transcript,
      `${JSON.stringify({
        uuid: randomUUID(),
        parentUuid: null,
        sessionId: session.id,
        timestamp: new Date().toISOString(),
        type: 'user',
        cwd: replacementRuntime.workspaceCwd,
        version: '0.29.9',
        message: {
          role: 'user',
          parts: [{ text: 'restore initial storage after replacement' }],
        },
      })}\n`,
      { flag: 'wx' },
    );
    const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
      withWorkspaceSnapshotConsumers(registry, repoDir, operation),
    );
    expect(
      (
        await runWithWorkspaceRuntimeStorage(replacementRuntime, () =>
          deleteDaemonSessions({
            sessionIds: [session.id],
            service: replacementService,
            bridge: {
              closeSession: async () => {},
              deleteSessionAttachments: async () => {},
            },
            coordinator,
            runtimeWorkspaceCwd: replacementRuntime.workspaceCwd,
          }),
        )
      ).removed,
    ).toEqual([session.id]);
    await expectRestorableSnapshot(fixture);
  });

  it('keeps consumer history usable across primary replacement and retry', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-primary-replace-'));
    const target = makeRetentionRepo(root, 'primary');
    const registry = createWorkspaceRegistry([target.runtime]);
    const entry = registry.primaryEntry;
    const previous = entry.current!.runtime;
    expect(registry.beginReplacement(entry, 'decrease')).toBe(true);
    expect(() => registry.primary).toThrow();

    const replacement = {
      ...previous,
      trusted: false,
      generationGuard: createWorkspaceGenerationGuard(),
      sessionRuntimeBaseDir: path.join(root, 'storage-replacement'),
    };
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      replacement,
      previous,
      () => registry.activateReplacement(entry, replacement, 'decrease'),
    );
    expect(entry.state).toBe('active');
    expect(entry.current?.runtime).toBe(replacement);

    registry.blockReplacement(entry, 'retry');
    entry.current = undefined;
    expect(registry.beginReplacement(entry, 'retry')).toBe(true);
    const retry = {
      ...replacement,
      trusted: true,
      generationGuard: createWorkspaceGenerationGuard(),
      sessionRuntimeBaseDir: path.join(root, 'storage-retry'),
    };
    const generation = await withWorkspaceSnapshotConsumerMutation(
      registry,
      retry,
      undefined,
      () => registry.activateReplacement(entry, retry, 'retry'),
    );
    expect(entry.state).toBe('active');
    expect(entry.current).toBeDefined();
    expect(generation.runtime).toBe(retry);

    const history = await new WorkspaceRegistrationStore(
      target.repo,
      path.join(target.home, '.qwen'),
    ).readSnapshotConsumerHistory();
    const repoCommonDir = await worktreeSnapshotAnchorKey(target.repo);
    for (const candidate of [replacement, retry]) {
      const [activeDir, archivedDir] = workspaceChatsDirs(candidate);
      expect(history.directories).toContainEqual({
        repoCommonDir,
        activeDir,
        archivedDir,
      });
    }
  });
});
