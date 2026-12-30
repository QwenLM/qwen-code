/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import {
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import type { ExecutionSandboxSettings } from '@qwen-code/settings/config/execution-sandbox-settings.js';
import { TrustLevel } from '@qwen-code/settings/config/trustedFolders.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import { clearRepoTopLevelCacheForTesting } from './repo-top-level-cache.js';
import { restoreSessionCore } from './session-restore.js';
import * as worktreeOwnershipOp from './worktree-ownership-op.js';
import {
  WorktreeMarkerInvalidError,
  WorktreeSidecarForeignWorkspaceError,
  WorktreeSidecarPathInvalidError,
} from './worktree-restore-errors.js';
import {
  WorktreeMarkerMissingError,
  WorktreeSessionSupersededError,
} from './worktree-reset-errors.js';

const mocks = vi.hoisted(() => ({
  resolveSessionIdForRestore: vi.fn(),
  assertSessionRestorable: vi.fn(),
  readLoadableLiveConversationMetadata: vi.fn(),
  reconcileDanglingPromptTerminals: vi.fn(),
  readDanglingPromptReconciliationTarget: vi.fn(),
  readRecentPromptTerminals: vi.fn(),
  sidecarPath: '',
  chatsDir: '',
  readCreationMetadata: vi.fn(),
}));

vi.mock('./session-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-archive.js')>()),
  resolveSessionIdForRestore: mocks.resolveSessionIdForRestore,
  assertSessionRestorable: mocks.assertSessionRestorable,
}));
vi.mock('../workspace-runtime-storage.js', () => ({
  runWithWorkspaceRuntimeStorage: (
    _runtime: unknown,
    fn: () => Promise<unknown>,
  ) => fn(),
  createWorkspaceRuntimeSessionService: () => ({
    getWorktreeSessionPath: () => mocks.sidecarPath,
    getChatsDirForArchiveState: () => mocks.chatsDir,
    readCreationMetadata: mocks.readCreationMetadata,
  }),
}));
vi.mock(
  '../support/runtime/live-session-source.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../support/runtime/live-session-source.js')
    >()),
    readLoadableLiveConversationMetadata:
      mocks.readLoadableLiveConversationMetadata,
  }),
);
vi.mock('../prompt-terminal-ledger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../prompt-terminal-ledger.js')>()),
  reconcileDanglingPromptTerminals: mocks.reconcileDanglingPromptTerminals,
  readDanglingPromptReconciliationTarget:
    mocks.readDanglingPromptReconciliationTarget,
  readRecentPromptTerminals: mocks.readRecentPromptTerminals,
}));

const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const tempDirs: string[] = [];

async function setupRealWorktreeFixture(opts?: {
  writeMarker?: string | null;
  legacySidecar?: boolean;
  sidecarOverrides?: Record<string, unknown>;
  createTargetAsFile?: boolean;
  symlinkTargetOutside?: boolean;
}) {
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(os.tmpdir(), 'session-restore-init-cwd-')),
  );
  tempDirs.push(root);
  const workspaceDir = path.join(root, 'repo');
  const otherWorkspaceDir = path.join(root, 'other-repo');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(otherWorkspaceDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  execFileSync('git', ['init', '-q', workspaceDir]);

  const worktreesRoot = path.join(workspaceDir, '.qwen', 'worktrees');
  await fs.mkdir(worktreesRoot, { recursive: true });
  const worktreeDir = path.join(worktreesRoot, 'my-task');
  if (opts?.createTargetAsFile) {
    await fs.writeFile(worktreeDir, 'not-a-directory');
  } else if (opts?.symlinkTargetOutside) {
    await fs.symlink(outsideDir, worktreeDir);
  } else {
    await fs.mkdir(worktreeDir, { recursive: true });
    if (opts?.writeMarker !== null) {
      const markerOwner = opts?.writeMarker ?? SESSION_ID;
      await writeWorktreeSessionMarker(worktreeDir, markerOwner);
    }
  }

  const sidecarPath = path.join(root, `${SESSION_ID}.worktree.json`);
  const sidecarData = {
    slug: 'my-task',
    worktreePath: worktreeDir,
    worktreeBranch: 'worktree-my-task',
    originalCwd: workspaceDir,
    originalBranch: 'main',
    originalHeadCommit: 'deadbeef',
    ...(opts?.legacySidecar ? {} : { workspaceCwd: workspaceDir }),
    ...opts?.sidecarOverrides,
  };
  await fs.writeFile(sidecarPath, JSON.stringify(sidecarData));
  mocks.sidecarPath = sidecarPath;

  return {
    root,
    workspaceDir,
    otherWorkspaceDir,
    outsideDir,
    worktreesRoot,
    worktreeDir,
    sidecarPath,
  };
}

function createFakeBridge(opts?: {
  honorInitialCwd?: boolean;
  attached?: boolean;
  initialReturnedCwd?: string;
  onBeforeLoadReturn?: () => Promise<void>;
}) {
  const loadCalls: Array<Record<string, unknown>> = [];
  const resumeCalls: Array<Record<string, unknown>> = [];
  const changeSessionCwd = vi.fn(
    async (_sessionId: string, req: { path: string }) => ({
      newCwd: req.path,
    }),
  );
  const setSessionWorktree = vi.fn();
  const killSession = vi.fn(async () => undefined);
  const detachClient = vi.fn(async () => undefined);
  const fireDeferredRestoreAskUserQuestionPrompt = vi.fn(() => false);
  const discardDeferredRestoreAskUserQuestionPrompt = vi.fn(() => undefined);

  const makeRestored = async (req: Record<string, unknown>) => {
    if (opts?.onBeforeLoadReturn) {
      await opts.onBeforeLoadReturn();
    }
    const reqInitial = req['initialCwd'] as { path: string } | undefined;
    const currentCwd =
      opts?.initialReturnedCwd ??
      (opts?.honorInitialCwd && reqInitial ? reqInitial.path : undefined);
    return {
      sessionId: SESSION_ID,
      clientId: 'client-1',
      attached: opts?.attached === true,
      hasActivePrompt: false,
      currentCwd,
    };
  };

  return {
    loadCalls,
    resumeCalls,
    bridge: {
      loadSession: vi.fn(async (req: Record<string, unknown>) => {
        loadCalls.push(req);
        return makeRestored(req);
      }),
      resumeSession: vi.fn(async (req: Record<string, unknown>) => {
        resumeCalls.push(req);
        return makeRestored(req);
      }),
      changeSessionCwd,
      setSessionWorktree,
      killSession,
      detachClient,
      fireDeferredRestoreAskUserQuestionPrompt,
      discardDeferredRestoreAskUserQuestionPrompt,
    },
  };
}

function makeRuntime(
  workspaceCwd: string,
  bridge: ReturnType<typeof createFakeBridge>['bridge'],
  overrides: {
    trusted?: boolean;
    effectiveEnv?: Readonly<NodeJS.ProcessEnv>;
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId: 'ws-1',
    workspaceCwd,
    primary: true,
    trusted: overrides.trusted ?? true,
    provenance: 'workspace',
    bridge,
    env: { effectiveEnv: overrides.effectiveEnv ?? {} },
  } as unknown as WorkspaceRuntime;
}

const archiveCoordinator = {
  runSharedMany: async <T>(_ids: string[], fn: () => Promise<T>) => fn(),
} as unknown as SessionArchiveCoordinator;

const requestedSessionIdAdmission = {
  reserveRestore: () => ({ release: vi.fn() }),
} as unknown as RequestedSessionIdAdmission;

beforeEach(() => {
  vi.clearAllMocks();
  clearRepoTopLevelCacheForTesting();
  mocks.chatsDir = '';
  mocks.resolveSessionIdForRestore.mockResolvedValue(SESSION_ID);
  mocks.assertSessionRestorable.mockResolvedValue(undefined);
  mocks.readCreationMetadata.mockResolvedValue({});
  mocks.readLoadableLiveConversationMetadata.mockResolvedValue(undefined);
  mocks.reconcileDanglingPromptTerminals.mockResolvedValue(undefined);
  mocks.readDanglingPromptReconciliationTarget.mockResolvedValue(undefined);
  mocks.readRecentPromptTerminals.mockResolvedValue([]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearRepoTopLevelCacheForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('session-restore worktree initialCwd, same-dir skip, and repoTop cache', () => {
  it.each(['load', 'resume'] as const)(
    'cold %s passes validated initialCwd, skips changeSessionCwd, and hits repo-top-level cache',
    async (action) => {
      const { workspaceDir, worktreesRoot, worktreeDir } =
        await setupRealWorktreeFixture();
      const repoTopSpy = vi.spyOn(
        GitWorktreeService.prototype,
        'getRepoTopLevel',
      );
      const { bridge, loadCalls, resumeCalls } = createFakeBridge({
        honorInitialCwd: true,
      });
      const runtime = makeRuntime(workspaceDir, bridge);

      const first = await restoreSessionCore({
        action,
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });

      expect(first.kind).toBe('restored');
      if (first.kind !== 'restored') return;
      expect(first.session.currentCwd).toBe(worktreeDir);
      expect(first.session.worktree?.path).toBe(worktreeDir);
      expect(first.session.worktreeState).toBe('persisted-v1');
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      expect(bridge.setSessionWorktree).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ path: worktreeDir, slug: 'my-task' }),
      );

      const calls = action === 'load' ? loadCalls : resumeCalls;
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        deferAutomaticWorkUntilCwdRestore: true,
        initialCwd: {
          path: worktreeDir,
          allowedRoots: [worktreesRoot],
        },
      });
      // Pre-restore + post-restore reconcile shared one cached git call.
      expect(repoTopSpy).toHaveBeenCalledTimes(1);

      // A second restore on the same workspace incurs zero extra git calls.
      const second = await restoreSessionCore({
        action,
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-2',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });
      expect(second.kind).toBe('restored');
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      expect(repoTopSpy).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['load', 'resume'] as const)(
    'falls back seamlessly to changeSessionCwd when an older ACP child omits initialCwd receipt (%s)',
    async (action) => {
      const { workspaceDir, worktreesRoot, worktreeDir } =
        await setupRealWorktreeFixture();
      const { bridge, loadCalls, resumeCalls } = createFakeBridge({
        honorInitialCwd: false,
      });
      const runtime = makeRuntime(workspaceDir, bridge);

      const result = await restoreSessionCore({
        action,
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });

      expect(result.kind).toBe('restored');
      if (result.kind !== 'restored') return;
      expect(result.session.currentCwd).toBe(worktreeDir);
      expect(result.session.worktreeState).toBe('persisted-v1');
      const calls = action === 'load' ? loadCalls : resumeCalls;
      expect(calls[0]?.['initialCwd']).toEqual({
        path: worktreeDir,
        allowedRoots: [worktreesRoot],
      });
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(1);
      expect(bridge.changeSessionCwd).toHaveBeenCalledWith(SESSION_ID, {
        path: worktreeDir,
        allowedRoots: [worktreesRoot],
      });
    },
  );

  it.each([
    { label: 'strict Part 4A', legacySidecar: false },
    { label: 'legacy tool', legacySidecar: true },
  ])(
    'skips redundant changeSessionCwd on warm attached restore already in realTarget ($label)',
    async ({ legacySidecar }) => {
      const { workspaceDir, worktreeDir } = await setupRealWorktreeFixture({
        legacySidecar,
      });
      const { bridge } = createFakeBridge({
        attached: true,
        initialReturnedCwd: worktreeDir,
      });
      const runtime = makeRuntime(workspaceDir, bridge);

      const result = await restoreSessionCore({
        action: 'load',
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-warm',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });

      expect(result.kind).toBe('restored');
      if (result.kind !== 'restored') return;
      expect(result.session.currentCwd).toBe(worktreeDir);
      expect(result.session.worktree?.path).toBe(worktreeDir);
      if (!legacySidecar) {
        expect(result.session.worktreeState).toBe('persisted-v1');
      }
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
    },
  );

  it('fails closed without passing initialCwd when worktree target is a symlink escaping managed roots', async () => {
    const { workspaceDir } = await setupRealWorktreeFixture({
      symlinkTargetOutside: true,
    });
    const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
    const runtime = makeRuntime(workspaceDir, bridge);

    await expect(
      restoreSessionCore({
        action: 'load',
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      }),
    ).rejects.toBeInstanceOf(WorktreeSidecarPathInvalidError);

    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
    expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
    expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
      requireZeroAttaches: true,
    });
  });

  it('fails closed without passing initialCwd when marker belongs to another session', async () => {
    const { workspaceDir } = await setupRealWorktreeFixture({
      writeMarker: 'other-owner-session',
    });
    const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
    const runtime = makeRuntime(workspaceDir, bridge);

    await expect(
      restoreSessionCore({
        action: 'load',
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      }),
    ).rejects.toBeInstanceOf(WorktreeMarkerInvalidError);

    expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
    expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
    expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
      requireZeroAttaches: true,
    });
  });

  it('omits initialCwd when marker is missing so Channel fails closed and non-Channel can still heal', async () => {
    const { workspaceDir } = await setupRealWorktreeFixture({
      writeMarker: null,
    });
    const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
    const runtime = makeRuntime(workspaceDir, bridge);

    await expect(
      restoreSessionCore({
        action: 'load',
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: { sourceType: 'channel', sourceId: 'tg' },
        isCancelled: () => false,
      }),
    ).rejects.toBeInstanceOf(WorktreeMarkerMissingError);

    expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
    expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
    expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
      requireZeroAttaches: true,
    });
  });

  it('omits initialCwd when worktree path is a regular file or runtime is untrusted or sidecar is foreign/superseded', async () => {
    // 1. Target is a regular file, not a directory.
    {
      const { workspaceDir } = await setupRealWorktreeFixture({
        createTargetAsFile: true,
      });
      const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
      await expect(
        restoreSessionCore({
          action: 'load',
          runtime: makeRuntime(workspaceDir, bridge),
          workspaceCwd: workspaceDir,
          sessionId: SESSION_ID,
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen: undefined,
          daemonLog: undefined,
          materializeLiveConversationDirectory: undefined,
          historyPageSize: undefined,
          liveReplayMode: undefined,
          compactedReplayMode: undefined,
          clientId: 'client-1',
          approvalMode: undefined,
          restoreSource: {},
          isCancelled: () => false,
        }),
      ).rejects.toThrow();
      expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
    }

    // 2. Untrusted runtime never uses the initialCwd fast path.
    {
      const { workspaceDir, worktreeDir } = await setupRealWorktreeFixture();
      const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
      const res = await restoreSessionCore({
        action: 'load',
        runtime: makeRuntime(workspaceDir, bridge, { trusted: false }),
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });
      expect(res.kind).toBe('restored');
      expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(1);
      expect(bridge.changeSessionCwd).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ path: worktreeDir }),
      );
    }

    // 3. Foreign workspace sidecar omits initialCwd and rejects.
    {
      const fixture = await setupRealWorktreeFixture();
      await fs.writeFile(
        fixture.sidecarPath,
        JSON.stringify({
          slug: 'my-task',
          worktreePath: fixture.worktreeDir,
          worktreeBranch: 'worktree-my-task',
          originalCwd: fixture.otherWorkspaceDir,
          workspaceCwd: fixture.otherWorkspaceDir,
          originalBranch: 'main',
          originalHeadCommit: 'deadbeef',
        }),
      );
      const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
      await expect(
        restoreSessionCore({
          action: 'load',
          runtime: makeRuntime(fixture.workspaceDir, bridge),
          workspaceCwd: fixture.workspaceDir,
          sessionId: SESSION_ID,
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen: undefined,
          daemonLog: undefined,
          materializeLiveConversationDirectory: undefined,
          historyPageSize: undefined,
          liveReplayMode: undefined,
          compactedReplayMode: undefined,
          clientId: 'client-1',
          approvalMode: undefined,
          restoreSource: {},
          isCancelled: () => false,
        }),
      ).rejects.toBeInstanceOf(WorktreeSidecarForeignWorkspaceError);
      expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
    }

    // 4. Superseded sidecar on Channel throws before bridge load.
    {
      const { workspaceDir } = await setupRealWorktreeFixture({
        sidecarOverrides: { supersededBy: 'replacement-session' },
      });
      const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
      await expect(
        restoreSessionCore({
          action: 'load',
          runtime: makeRuntime(workspaceDir, bridge),
          workspaceCwd: workspaceDir,
          sessionId: SESSION_ID,
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen: undefined,
          daemonLog: undefined,
          materializeLiveConversationDirectory: undefined,
          historyPageSize: undefined,
          liveReplayMode: undefined,
          compactedReplayMode: undefined,
          clientId: 'client-1',
          approvalMode: undefined,
          restoreSource: { sourceType: 'channel', sourceId: 'tg' },
          isCancelled: () => false,
        }),
      ).rejects.toBeInstanceOf(WorktreeSessionSupersededError);
      expect(loadCalls).toHaveLength(0);
    }
  });

  it('still enforces "Worktree sidecar changed during restore" and kills the cold session even when initialCwd succeeded', async () => {
    const { workspaceDir, sidecarPath } = await setupRealWorktreeFixture();
    const { bridge } = createFakeBridge({
      honorInitialCwd: true,
      onBeforeLoadReturn: async () => {
        await fs.rm(sidecarPath, { force: true });
      },
    });
    const runtime = makeRuntime(workspaceDir, bridge);

    await expect(
      restoreSessionCore({
        action: 'load',
        runtime,
        workspaceCwd: workspaceDir,
        sessionId: SESSION_ID,
        archiveCoordinator,
        requestedSessionIdAdmission,
        assertRuntimeGenerationOpen: undefined,
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      }),
    ).rejects.toThrow('Worktree sidecar changed during restore');

    expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
      requireZeroAttaches: true,
    });
    expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
  });

  it('omits initialCwd and rejects when sidecar repoints to another checkout while waiting for the ownership lock', async () => {
    const { workspaceDir, worktreesRoot, worktreeDir, sidecarPath } =
      await setupRealWorktreeFixture();
    const secondWorktree = path.join(worktreesRoot, 'second-task');
    await fs.mkdir(secondWorktree, { recursive: true });
    await writeWorktreeSessionMarker(secondWorktree, SESSION_ID);

    // Deterministically rewrite the sidecar at the exact instant the restore
    // acquires the ownership lock for worktreeDir, so the locked read sees
    // secondWorktree (mismatching heldWorktreeOwnershipLockKey).
    const origAcquire = worktreeOwnershipOp.acquireWorktreeOwnershipOp;
    const acquireSpy = vi
      .spyOn(worktreeOwnershipOp, 'acquireWorktreeOwnershipOp')
      .mockImplementation(async (key) => {
        const release = await origAcquire(key);
        await fs.writeFile(
          sidecarPath,
          JSON.stringify({
            slug: 'second-task',
            worktreePath: secondWorktree,
            worktreeBranch: 'worktree-second-task',
            originalCwd: workspaceDir,
            workspaceCwd: workspaceDir,
            originalBranch: 'main',
            originalHeadCommit: 'deadbeef',
          }),
        );
        return release;
      });
    const { bridge, loadCalls } = createFakeBridge({ honorInitialCwd: true });
    const runtime = makeRuntime(workspaceDir, bridge);
    try {
      await expect(
        restoreSessionCore({
          action: 'load',
          runtime,
          workspaceCwd: workspaceDir,
          sessionId: SESSION_ID,
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen: undefined,
          daemonLog: undefined,
          materializeLiveConversationDirectory: undefined,
          historyPageSize: undefined,
          liveReplayMode: undefined,
          compactedReplayMode: undefined,
          clientId: 'client-1',
          approvalMode: undefined,
          restoreSource: {},
          isCancelled: () => false,
        }),
      ).rejects.toThrow();

      expect(acquireSpy).toHaveBeenCalledWith(worktreeDir);
      expect(loadCalls).toHaveLength(1);
      expect(loadCalls[0]?.['initialCwd']).toBeUndefined();
      expect(bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
        requireZeroAttaches: true,
      });
    } finally {
      acquireSpy.mockRestore();
    }
  });

  it.each(['load', 'resume'] as const)(
    'restores non-worktree subdirectory sessions with initialCwd and respects trust, sandbox, and worktree gates (%s)',
    async (action) => {
      const root = await fs.realpath(
        await fs.mkdtemp(path.join(os.tmpdir(), 'session-restore-subdir-cwd-')),
      );
      tempDirs.push(root);
      const qwenHome = path.join(root, 'qwen-home');
      const workspaceDir = path.join(root, 'repo');
      const subdir = path.join(workspaceDir, 'sessions', SESSION_ID);
      const privateSubdir = path.join(workspaceDir, 'private', 'sub');
      const chatsDir = path.join(root, 'chats');
      await fs.mkdir(qwenHome, { recursive: true });
      await fs.mkdir(subdir, { recursive: true });
      await fs.mkdir(privateSubdir, { recursive: true });
      await fs.mkdir(chatsDir, { recursive: true });
      mocks.sidecarPath = path.join(root, 'absent.worktree.json');
      mocks.chatsDir = chatsDir;
      const baseEnv: Readonly<NodeJS.ProcessEnv> = { QWEN_HOME: qwenHome };

      const runRestore = async (opts?: {
        honorInitialCwd?: boolean;
        trusted?: boolean;
        effectiveEnv?: Readonly<NodeJS.ProcessEnv>;
        executionSandbox?: ExecutionSandboxSettings;
        clientId?: string;
      }) => {
        const fake = createFakeBridge({
          honorInitialCwd: opts?.honorInitialCwd ?? true,
        });
        const res = await restoreSessionCore({
          action,
          runtime: makeRuntime(workspaceDir, fake.bridge, {
            trusted: opts?.trusted,
            effectiveEnv: opts?.effectiveEnv ?? baseEnv,
          }),
          workspaceCwd: workspaceDir,
          sessionId: SESSION_ID,
          archiveCoordinator,
          requestedSessionIdAdmission,
          assertRuntimeGenerationOpen: undefined,
          daemonLog: undefined,
          materializeLiveConversationDirectory: undefined,
          historyPageSize: undefined,
          liveReplayMode: undefined,
          compactedReplayMode: undefined,
          clientId: opts?.clientId ?? 'client-1',
          approvalMode: undefined,
          restoreSource: {},
          isCancelled: () => false,
          ...(opts?.executionSandbox
            ? { executionSandbox: opts.executionSandbox }
            : {}),
        });
        const calls = action === 'load' ? fake.loadCalls : fake.resumeCalls;
        return { res, calls, bridge: fake.bridge };
      };

      writeSessionCwdSidecar(
        sessionCwdSidecarPath(chatsDir, SESSION_ID),
        subdir,
        workspaceDir,
      );

      const honored = await runRestore({ honorInitialCwd: true });
      expect(honored.res.kind).toBe('restored');
      if (honored.res.kind !== 'restored') return;
      expect(honored.res.session.currentCwd).toBe(subdir);
      expect(honored.calls[0]).toMatchObject({
        initialCwd: { path: subdir, allowedRoots: [workspaceDir] },
      });
      expect(honored.bridge.changeSessionCwd).toHaveBeenCalledTimes(0);

      // Older child ignoring initialCwd falls back to changeSessionCwd.
      const fallback = await runRestore({ honorInitialCwd: false });
      expect(fallback.res.kind).toBe('restored');
      if (fallback.res.kind !== 'restored') return;
      expect(fallback.res.session.currentCwd).toBe(subdir);
      expect(fallback.bridge.changeSessionCwd).toHaveBeenCalledWith(
        SESSION_ID,
        { path: subdir, allowedRoots: [workspaceDir] },
      );

      // Omitted under tools.executionSandbox, restrictive seatbelt, or untrusted runtime.
      for (const opts of [
        {
          executionSandbox: {
            filesystem: 'workspace-write',
            network: 'closed',
          } as ExecutionSandboxSettings,
        },
        {
          effectiveEnv: {
            ...baseEnv,
            SEATBELT_PROFILE: 'restrictive-open',
          },
        },
        { trusted: false },
      ]) {
        const gated = await runRestore(opts);
        expect(gated.res.kind).toBe('restored');
        expect(gated.calls[0]?.['initialCwd']).toBeUndefined();
        expect(gated.bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      }

      // Folder trust enabled: untrusted nested subdir restores at workspace root,
      // while a trusted subdir still forwards initialCwd.
      await fs.writeFile(
        path.join(qwenHome, 'settings.json'),
        JSON.stringify({ security: { folderTrust: { enabled: true } } }),
      );
      await fs.writeFile(
        path.join(qwenHome, 'trustedFolders.json'),
        JSON.stringify({
          [workspaceDir]: TrustLevel.TRUST_FOLDER,
          [path.join(workspaceDir, 'private')]: TrustLevel.DO_NOT_TRUST,
        }),
      );
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(chatsDir, SESSION_ID),
        privateSubdir,
        workspaceDir,
      );
      const untrustedSub = await runRestore();
      expect(untrustedSub.res.kind).toBe('restored');
      expect(untrustedSub.calls[0]?.['initialCwd']).toBeUndefined();
      expect(untrustedSub.bridge.changeSessionCwd).toHaveBeenCalledTimes(0);

      writeSessionCwdSidecar(
        sessionCwdSidecarPath(chatsDir, SESSION_ID),
        subdir,
        workspaceDir,
      );
      const trustedSub = await runRestore();
      expect(trustedSub.res.kind).toBe('restored');
      expect(trustedSub.calls[0]).toMatchObject({
        initialCwd: { path: subdir, allowedRoots: [workspaceDir] },
      });

      // Reset user settings to test worktree/containment exclusions cleanly.
      await fs.writeFile(path.join(qwenHome, 'settings.json'), '{}');

      const outside = path.join(root, 'outside');
      const defaultWt = path.join(workspaceDir, '.qwen', 'worktrees', 'wt1');
      const customWt = path.join(workspaceDir, '.worktrees', 'wt2');
      await fs.mkdir(outside, { recursive: true });
      await fs.mkdir(defaultWt, { recursive: true });
      await fs.mkdir(customWt, { recursive: true });
      const linkSub = path.join(workspaceDir, 'sessions', 'escape');
      await fs.symlink(outside, linkSub, 'junction');
      for (const candidate of [
        { cwd: linkSub, projectRoot: workspaceDir },
        { cwd: subdir, projectRoot: outside },
        { cwd: defaultWt, projectRoot: workspaceDir },
      ]) {
        writeSessionCwdSidecar(
          sessionCwdSidecarPath(chatsDir, SESSION_ID),
          candidate.cwd,
          candidate.projectRoot,
        );
        const ignored = await runRestore();
        expect(ignored.res.kind).toBe('restored');
        expect(ignored.calls[0]?.['initialCwd']).toBeUndefined();
        expect(ignored.bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      }

      // Custom worktree.root excludes BOTH <ws>/<custom-root>/* AND default .qwen/worktrees/*.
      await fs.mkdir(path.join(workspaceDir, '.qwen'), { recursive: true });
      await fs.writeFile(
        path.join(workspaceDir, '.qwen', 'settings.json'),
        JSON.stringify({ worktree: { root: '.worktrees' } }),
      );
      for (const wtDir of [customWt, defaultWt]) {
        writeSessionCwdSidecar(
          sessionCwdSidecarPath(chatsDir, SESSION_ID),
          wtDir,
          workspaceDir,
        );
        const gatedWt = await runRestore();
        expect(gatedWt.res.kind).toBe('restored');
        expect(gatedWt.calls[0]?.['initialCwd']).toBeUndefined();
        expect(gatedWt.bridge.changeSessionCwd).toHaveBeenCalledTimes(0);
      }
    },
  );
});
