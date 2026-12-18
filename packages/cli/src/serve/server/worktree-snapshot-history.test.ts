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
import { releaseDetachedSnapshotAnchorIfUnused } from './worktree-snapshot-anchor-cleanup.js';
import { createWorkspaceTrustReconciler } from '../workspace-trust-reconciler.js';
import type { DaemonTrustPolicySnapshot } from '@qwen-code/serve/support/config/daemon-trust-policy.js';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import { WorkspaceRegistrationStore } from '../workspace-registration-store.js';
import {
  SessionArchiveCoordinator,
  deleteDaemonSessions,
} from './session-archive.js';
import { GitWorktreeService } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { readWorktreeSessionStrict } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import {
  configureRetention,
  expectRetainedSnapshot,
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

const anchorRestoreFailures = vi.hoisted(() => ({
  refs: new Set<string>(),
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

        if (
          anchorRestoreFailures.refs.has(ref) &&
          args.includes('update-ref') &&
          !args.includes('-d')
        ) {
          anchorRestoreFailures.refs.delete(ref);
          throw new Error(`injected restore failure for ${ref}`);
        }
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
    anchorRestoreFailures.refs.clear();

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

  it('does not release a removed consumer when its history store disappears', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-missing-store-'));
    const fixture = await setupConsumer(root, 'missing-history-store');
    const { target, otherRuntime, session } = fixture;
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

    const store = new WorkspaceRegistrationStore(
      target.repo,
      path.join(target.home, '.qwen'),
    );
    await fs.promises.rm(store.filePath);
    await store.setWorkspaceOrder([]);
    const restartedRegistry = createWorkspaceRegistry([target.runtime]);
    expect(
      (await deletePrimarySession(fixture, restartedRegistry)).removed,
    ).toEqual([session.id]);
    await withWorkspaceSnapshotConsumerMutation(
      restartedRegistry,
      otherRuntime,
      undefined,
      () => restartedRegistry.add(otherRuntime),
    );
    await expectRestorableSnapshot(fixture);
  });

  it('uses the parent-process environment when effectiveEnv is omitted', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-parent-env-'));
    const fixture = await setupConsumer(root, 'parent-process-env');
    const { target, otherRuntime } = fixture;
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = path.join(target.home, '.qwen');
    const registry = createWorkspaceRegistry([
      {
        ...target.runtime,
        workspaceId: 'parent-process-env-primary',
        primary: true,
        env: { mode: 'parent-process', overlayKeys: [] },
      },
    ]);
    try {
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        otherRuntime,
        undefined,
        () => registry.add(otherRuntime),
      );
      expect(registry.getByWorkspaceCwd(otherRuntime.workspaceCwd)).toBe(
        otherRuntime,
      );
      const history = await new WorkspaceRegistrationStore(
        target.repo,
        path.join(target.home, '.qwen'),
      ).readSnapshotConsumerHistory();
      expect(history.complete).toBe(true);
      expect(history.directories).toContainEqual({
        repoCommonDir: await worktreeSnapshotAnchorKey(target.repo),
        activeDir: workspaceChatsDirs(otherRuntime)[0],
        archivedDir: workspaceChatsDirs(otherRuntime)[1],
      });
    } finally {
      if (previousQwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = previousQwenHome;
      }
    }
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
    await withWorkspaceSnapshotConsumerMutation(
      registry,
      target.runtime,
      undefined,
      () => undefined,
    );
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

  it.skipIf(process.platform === 'win32')(
    'restores the saved ref before publishing after a restore failure',
    async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-anchor-retry-'));
      const shimDir = path.join(root, 'git-shim');
      const controlDir = path.join(root, 'control');
      fs.mkdirSync(shimDir);
      fs.mkdirSync(controlDir);
      const realGit = execFileSync('which', ['git'], {
        encoding: 'utf8',
      }).trim();
      const originalPath = process.env['PATH'];
      fs.writeFileSync(
        path.join(shimDir, 'git'),
        `#!/bin/bash
REAL_GIT=${JSON.stringify(realGit)}
PROBE_CONTROL=${JSON.stringify(controlDir)}
has_update_ref=false
is_delete=false
for arg in "$@"; do
  [[ "$arg" == "update-ref" ]] && has_update_ref=true
  [[ "$arg" == "-d" ]] && is_delete=true
done
for arg in "$@"; do
  if [[ "$arg" == "rev-parse" && "\${PWD##*/}" == "other-linked-workspace" && -f "$PROBE_CONTROL/hold-probe" && ! -f "$PROBE_CONTROL/release-probe" ]]; then
    : > "$PROBE_CONTROL/probe-reached"
    for ((n=0; n<500; n++)); do
      [[ -f "$PROBE_CONTROL/release-probe" ]] && break
      sleep 0.02
    done
  fi
done
if [[ "$has_update_ref" == true && "$is_delete" == false && -f "$PROBE_CONTROL/fail-restore" ]]; then
  rm -f "$PROBE_CONTROL/fail-restore"
  echo "injected ref restore failure" >&2
  exit 73
fi
"$REAL_GIT" "$@"
result=$?
if [[ "$has_update_ref" == true && "$is_delete" == true && "$result" == "0" ]]; then
  : > "$PROBE_CONTROL/deleted-ref"
  for ((n=0; n<500; n++)); do
    [[ -f "$PROBE_CONTROL/release-delete" ]] && break
    sleep 0.02
  done
fi
exit "$result"
`,
        { mode: 0o755 },
      );
      process.env['PATH'] = `${shimDir}${path.delimiter}${originalPath ?? ''}`;
      const waitForFile = async (name: string) => {
        for (let attempt = 0; attempt < 500; attempt++) {
          if (fs.existsSync(path.join(controlDir, name))) return;
          await new Promise<void>((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`Timed out waiting for ${name}`);
      };
      let deletion: Promise<unknown> | undefined;
      let registration: Promise<unknown> | undefined;
      try {
        const target = makeRetentionRepo(root, 'retry-primary');
        const otherWorkspace = path.join(root, 'other-linked-workspace');
        git(
          target.repo,
          target.home,
          'worktree',
          'add',
          '--detach',
          otherWorkspace,
        );
        fs.writeFileSync(path.join(target.repo, 'retry-base.txt'), 'base\n');
        git(target.repo, target.home, 'add', 'retry-base.txt');
        git(
          target.repo,
          target.home,
          'commit',
          '-qm',
          'retry base',
          '--no-verify',
        );
        const base = git(target.repo, target.home, 'rev-parse', 'HEAD');
        const sessionId = 'restore-retry';
        const ref = `refs/qwen-worktree-snapshots/${sessionId}`;
        git(target.repo, target.home, 'update-ref', ref, base);
        git(target.repo, target.home, 'reset', '--hard', 'HEAD~1');
        expect(
          git(
            target.repo,
            target.home,
            'for-each-ref',
            '--format=%(objectname)',
            ref,
          ),
        ).toBe(base);
        fs.writeFileSync(path.join(controlDir, 'fail-restore'), 'fail');
        fs.writeFileSync(path.join(controlDir, 'hold-probe'), 'hold');
        const registry = createWorkspaceRegistry([
          { ...target.runtime, primary: true },
        ]);
        const otherRuntime = {
          ...target.runtime,
          primary: false,
          workspaceId: 'other-restore-retry',
          workspaceCwd: otherWorkspace,
        };
        await withWorkspaceSnapshotConsumerMutation(
          registry,
          target.runtime,
          undefined,
          () => undefined,
        );
        const coordinator = new SessionArchiveCoordinator(
          (repoDir, operation) =>
            withWorkspaceSnapshotConsumers(registry, repoDir, operation),
        );
        deletion = releaseDetachedSnapshotAnchorIfUnused({
          service: target.service,
          sessionId,
          runtimeWorkspaceCwd: target.repo,
          withSnapshotConsumers: coordinator.withSharedAnchorSnapshotConsumers,
          logPreserve: () => {},
        });
        deletion.catch(() => {});
        await waitForFile('deleted-ref');
        registration = withWorkspaceSnapshotConsumerMutation(
          registry,
          otherRuntime,
          undefined,
          () => registry.add(otherRuntime),
        );
        registration.catch(() => {});
        await waitForFile('probe-reached');
        fs.writeFileSync(path.join(controlDir, 'release-delete'), 'release');
        await expect(deletion).rejects.toThrow(
          'Failed to restore snapshot ref',
        );
        expect(
          git(
            target.repo,
            target.home,
            'for-each-ref',
            '--format=%(objectname)',
            ref,
          ),
        ).toBe('');
        fs.writeFileSync(path.join(controlDir, 'release-probe'), 'release');
        await registration;
        expect(
          registry.getEntryByWorkspaceCwd(otherRuntime.workspaceCwd)?.state,
        ).toBe('active');
        expect(
          git(
            target.repo,
            target.home,
            'for-each-ref',
            '--format=%(objectname)',
            ref,
          ),
        ).toBe(base);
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
      } finally {
        fs.writeFileSync(path.join(controlDir, 'release-delete'), 'release');
        fs.writeFileSync(path.join(controlDir, 'release-probe'), 'release');
        await Promise.allSettled([deletion, registration]);
        if (originalPath === undefined) {
          delete process.env['PATH'];
        } else {
          process.env['PATH'] = originalPath;
        }
      }
    },
  );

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

  it.each([false, true])(
    'discards only a failed attempt snapshot after proving the checkout intact (keep legacy=%s)',
    async (keepLegacy) => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-attempt-anchor-'));
      const target = makeRetentionRepo(root, 'primary');
      configureRetention(target, 1);
      const originalBase = git(target.repo, target.home, 'rev-parse', 'HEAD');
      fs.writeFileSync(path.join(target.repo, 'orphaned-base.txt'), 'orphan\n');
      git(target.repo, target.home, 'add', 'orphaned-base.txt');
      git(target.repo, target.home, 'commit', '-qm', 'orphan', '--no-verify');
      target.head = git(target.repo, target.home, 'rev-parse', 'HEAD');
      const old = await makeRetainedSession(target, {
        slug: 'retained-after-refusal',
        dirty: true,
        activity: '2026-01-01T00:00:00.000Z',
      });
      await makeRetainedSession(target, {
        slug: 'newest',
        activity: '2026-01-02T00:00:00.000Z',
      });
      const legacyPath = keepLegacy
        ? path.join(
            path.dirname(old.sidecarPath),
            `${old.id}.older.worktree-snapshot.tar.gz`,
          )
        : undefined;
      if (legacyPath) fs.writeFileSync(legacyPath, 'historical archive');
      git(target.repo, target.home, 'reset', '--hard', originalBase);
      expect(
        fs.existsSync(path.join(target.repo, '.qwen', 'settings.json')),
      ).toBe(true);
      const unrelated = path.join(
        path.dirname(old.sidecarPath),
        'unrelated.1.1.worktree-snapshot.tar.gz',
      );
      fs.writeFileSync(unrelated, 'unrelated-orphan');
      const refusal = vi
        .spyOn(GitWorktreeService.prototype, 'removeUserWorktree')
        .mockResolvedValue({ success: false, error: 'injected refusal' });

      const registry = createWorkspaceRegistry([target.runtime]);
      // Establish the initialized-history state this release assertion requires.
      await withWorkspaceSnapshotConsumerMutation(
        registry,
        target.runtime,
        undefined,
        () => undefined,
      );
      const coordinator = new SessionArchiveCoordinator((repoDir, operation) =>
        withWorkspaceSnapshotConsumers(registry, repoDir, operation),
      );
      expect(
        (
          await sweepWorktreeRetentionOnce(
            target.runtime,
            registry,
            coordinator,
          )
        ).removed,
      ).toEqual([]);
      expect(fs.existsSync(old.worktreePath)).toBe(true);
      expect(
        fs
          .readdirSync(path.dirname(old.sidecarPath))
          .filter(
            (entry) =>
              entry.startsWith(`${old.id}.`) &&
              entry.includes('.worktree-snapshot.'),
          ),
      ).toEqual(legacyPath ? [path.basename(legacyPath)] : []);
      const ref = `refs/qwen-worktree-snapshots/${old.id}`;
      expect(
        git(
          target.repo,
          target.home,
          'for-each-ref',
          '--format=%(objectname)',
          ref,
        ),
      ).toBe(keepLegacy ? target.head : '');
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('unrelated-orphan');
      const binding = await readWorktreeSessionStrict(old.sidecarPath);
      expect(binding.state).toBe('valid');
      if (binding.state === 'valid') {
        expect(binding.session.worktreeRemoved).toBeUndefined();
      }

      refusal.mockRestore();
      expect(
        (
          await sweepWorktreeRetentionOnce(
            target.runtime,
            registry,
            coordinator,
          )
        ).removed,
      ).toEqual([old.id]);
      await expectRetainedSnapshot(target, old);
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('unrelated-orphan');
    },
  );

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
