/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionArchivedError,
  SessionNotFoundError,
} from '../acp-session-bridge.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import { WorktreeSessionSupersededError } from './worktree-reset-errors.js';
import { restoreSessionCore } from './session-restore.js';

const mocks = vi.hoisted(() => ({
  readWorktreeSessionStrict: vi.fn(),
  resolveSessionIdForRestore: vi.fn(),
  assertSessionRestorable: vi.fn(),
  readLoadableLiveConversationMetadata: vi.fn(),
  reconcileDanglingPromptTerminals: vi.fn(),
  readDanglingPromptReconciliationTarget: vi.fn(),
  readRecentPromptTerminals: vi.fn(),
  hydrateSessionDisplayName: vi.fn(),
  sessionService: {
    getWorktreeSessionPath: vi.fn((id: string) => `/store/${id}.worktree.json`),
    readCreationMetadata: vi.fn(),
    getSessionListItem: vi.fn(),
  },
}));

vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
    >()),
    readWorktreeSessionStrict: mocks.readWorktreeSessionStrict,
  }),
);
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
  createWorkspaceRuntimeSessionService: () => mocks.sessionService,
}));
vi.mock(
  '@qwen-code/serve/support/runtime/live-session-source.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/serve/support/runtime/live-session-source.js')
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
vi.mock('./session-display-name.js', () => ({
  hydrateSessionDisplayName: mocks.hydrateSessionDisplayName,
}));

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const REPLACEMENT_SESSION_ID = '22222222-3333-4444-8555-666666666666';
const WORKSPACE_CWD = '/ws';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeBridge(overrides: Record<string, unknown> = {}) {
  return {
    loadSession: vi.fn(async () => ({
      sessionId: SESSION_ID,
      clientId: 'client-1',
      attached: false,
      hasActivePrompt: false,
      currentCwd: undefined as string | undefined,
    })),
    resumeSession: vi.fn(async () => ({
      sessionId: SESSION_ID,
      clientId: 'client-1',
      attached: false,
      hasActivePrompt: false,
      currentCwd: undefined as string | undefined,
    })),
    detachClient: vi.fn(async () => {}),
    killSession: vi.fn(async () => true),
    changeSessionCwd: vi.fn(async (_id: string, req: { path: string }) => ({
      newCwd: req.path,
    })),
    setSessionWorktree: vi.fn(),
    fireDeferredRestoreAskUserQuestionPrompt: undefined,
    discardDeferredRestoreAskUserQuestionPrompt: undefined,
    ...overrides,
  };
}

function fakeRuntime(
  bridge: ReturnType<typeof fakeBridge>,
  provenance: WorkspaceRuntimeProvenance = 'existing',
): WorkspaceRuntime {
  return {
    bridge,
    workspaceCwd: WORKSPACE_CWD,
    workspaceId: 'ws-1',
    provenance,
    sessionRuntimeBaseDir: '/store',
    trusted: true,
  } as unknown as WorkspaceRuntime;
}

const archiveCoordinator = {
  runSharedMany: async <T>(_ids: string[], fn: () => Promise<T>) => fn(),
} as unknown as SessionArchiveCoordinator;

function buildCoreOptions(
  runtime: WorkspaceRuntime,
  overrides: Partial<Parameters<typeof restoreSessionCore>[0]> = {},
) {
  const release = vi.fn();
  const admission = {
    reserveRestore: vi.fn(() => ({ release })),
  } as unknown as RequestedSessionIdAdmission;
  return {
    release,
    options: {
      action: 'load' as const,
      runtime,
      workspaceCwd: WORKSPACE_CWD,
      sessionId: SESSION_ID,
      archiveCoordinator,
      requestedSessionIdAdmission: admission,
      assertRuntimeGenerationOpen: undefined,
      daemonLog: undefined,
      materializeLiveConversationDirectory: undefined,
      historyPageSize: undefined,
      liveReplayMode: undefined,
      compactedReplayMode: undefined,
      clientId: undefined,
      approvalMode: undefined,
      restoreSource: {},
      isCancelled: () => false,
      ...overrides,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveSessionIdForRestore.mockResolvedValue(SESSION_ID);
  mocks.assertSessionRestorable.mockResolvedValue('active');
  mocks.sessionService.readCreationMetadata.mockResolvedValue({});
  mocks.readLoadableLiveConversationMetadata.mockResolvedValue({});
  mocks.readWorktreeSessionStrict.mockResolvedValue({ state: 'missing' });
  mocks.readDanglingPromptReconciliationTarget.mockResolvedValue(undefined);
  mocks.reconcileDanglingPromptTerminals.mockResolvedValue(undefined);
  mocks.hydrateSessionDisplayName.mockResolvedValue(undefined);
  mocks.readRecentPromptTerminals.mockResolvedValue([]);
});

describe('restoreSessionCore parallel read-only checks', () => {
  it('runs assertSessionRestorable, readCreationMetadata, and readWorktreeSessionStrict concurrently', async () => {
    const locationGate = createDeferred<'active'>();
    const metadataGate = createDeferred<Record<string, unknown>>();
    const sidecarGate = createDeferred<{ state: 'missing' }>();

    mocks.assertSessionRestorable.mockImplementation(
      () => locationGate.promise,
    );
    mocks.sessionService.readCreationMetadata.mockImplementation(
      () => metadataGate.promise,
    );
    mocks.readWorktreeSessionStrict.mockImplementation(
      () => sidecarGate.promise,
    );

    const bridge = fakeBridge();
    const { options } = buildCoreOptions(fakeRuntime(bridge));
    const pending = restoreSessionCore(options);

    // All three independent read-only checks must be in flight simultaneously.
    await vi.waitFor(() => {
      expect(mocks.assertSessionRestorable).toHaveBeenCalledTimes(1);
      expect(mocks.sessionService.readCreationMetadata).toHaveBeenCalledTimes(
        1,
      );
      expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(1);
    });

    locationGate.resolve('active');
    metadataGate.resolve({});
    sidecarGate.resolve({ state: 'missing' });

    await expect(pending).resolves.toMatchObject({ kind: 'restored' });
  });

  it('preserves assertSessionRestorable error precedence over metadata and sidecar failures', async () => {
    mocks.assertSessionRestorable.mockRejectedValue(
      new SessionArchivedError(SESSION_ID),
    );
    mocks.sessionService.readCreationMetadata.mockRejectedValue(
      new Error('metadata read failed'),
    );
    mocks.readWorktreeSessionStrict.mockRejectedValue(
      new Error('sidecar read failed'),
    );

    const bridge = fakeBridge();
    const { options, release } = buildCoreOptions(fakeRuntime(bridge));

    await expect(restoreSessionCore(options)).rejects.toBeInstanceOf(
      SessionArchivedError,
    );
    expect(bridge.loadSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('throws SessionNotFoundError when metadata is missing even if sidecar read rejects', async () => {
    mocks.sessionService.readCreationMetadata.mockResolvedValue(undefined);
    mocks.readWorktreeSessionStrict.mockRejectedValue(
      new Error('sidecar I/O failure'),
    );

    const bridge = fakeBridge();
    const { options, release } = buildCoreOptions(fakeRuntime(bridge));

    await expect(restoreSessionCore(options)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    expect(bridge.loadSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('skips worktree sidecar reads on live-conversation runtimes and preserves missing-location 404', async () => {
    mocks.assertSessionRestorable.mockResolvedValue(undefined);
    const bridge = fakeBridge();
    const { options } = buildCoreOptions(
      fakeRuntime(bridge, 'live-conversation'),
      {
        materializeLiveConversationDirectory: async () => '/ws/live/1',
      },
    );

    await expect(restoreSessionCore(options)).rejects.toBeInstanceOf(
      SessionNotFoundError,
    );
    expect(mocks.readWorktreeSessionStrict).not.toHaveBeenCalled();
    expect(mocks.readLoadableLiveConversationMetadata).toHaveBeenCalledTimes(1);
  });

  it('keeps channel restore ownership-lock and superseded check semantics intact', async () => {
    const strictSidecar = {
      state: 'valid' as const,
      session: {
        workspaceCwd: WORKSPACE_CWD,
        originalCwd: WORKSPACE_CWD,
        worktreePath: `${WORKSPACE_CWD}/.qwen/worktrees/task`,
        worktreeBranch: 'worktree-task',
        slug: 'task',
      },
    };
    const supersededSidecar = {
      state: 'valid' as const,
      session: {
        ...strictSidecar.session,
        supersededBy: REPLACEMENT_SESSION_ID,
      },
    };
    // Pre-read sees the strict sidecar; locked read observes the supersede link.
    mocks.readWorktreeSessionStrict
      .mockResolvedValueOnce(strictSidecar)
      .mockResolvedValueOnce(supersededSidecar);

    const bridge = fakeBridge();
    const { options, release } = buildCoreOptions(fakeRuntime(bridge), {
      restoreSource: { sourceType: 'channel', sourceId: 'ch-1' },
    });

    await expect(restoreSessionCore(options)).rejects.toBeInstanceOf(
      WorktreeSessionSupersededError,
    );
    expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(2);
    expect(bridge.loadSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('runs hydrateSessionDisplayName and readRecentPromptTerminals concurrently after load', async () => {
    const displayNameGate = createDeferred<string | undefined>();
    const terminalsGate = createDeferred<[]>();
    mocks.hydrateSessionDisplayName.mockImplementation(
      () => displayNameGate.promise,
    );
    mocks.readRecentPromptTerminals.mockImplementation(
      () => terminalsGate.promise,
    );

    const bridge = fakeBridge();
    const { options } = buildCoreOptions(fakeRuntime(bridge));
    const pending = restoreSessionCore(options);

    await vi.waitFor(() => {
      expect(mocks.hydrateSessionDisplayName).toHaveBeenCalledTimes(1);
      expect(mocks.readRecentPromptTerminals).toHaveBeenCalledTimes(1);
    });

    displayNameGate.resolve('Hydrated Title');
    terminalsGate.resolve([]);

    const result = await pending;
    expect(result).toMatchObject({
      kind: 'restored',
      session: { displayName: 'Hydrated Title' },
    });
  });

  it('cleans up restored session when assertRuntimeGenerationOpen throws after post-restore reads', async () => {
    let generationCallCount = 0;
    const assertRuntimeGenerationOpen = vi.fn(() => {
      generationCallCount += 1;
      // Calls 1..4 succeed before post-restore hydration; fail on the final check.
      if (generationCallCount >= 5) {
        throw new Error('runtime generation closed');
      }
    });
    const bridge = fakeBridge();
    const { options, release } = buildCoreOptions(fakeRuntime(bridge), {
      assertRuntimeGenerationOpen,
    });

    await expect(restoreSessionCore(options)).rejects.toThrow(
      'runtime generation closed',
    );
    expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
      requireZeroAttaches: true,
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it('preserves assertSessionRestorable precedence even if a sibling check throws synchronously', async () => {
    mocks.assertSessionRestorable.mockRejectedValue(
      new SessionArchivedError(SESSION_ID),
    );
    mocks.readWorktreeSessionStrict.mockImplementation(() => {
      throw new Error('sync sidecar failure');
    });

    const bridge = fakeBridge();
    const { options, release } = buildCoreOptions(fakeRuntime(bridge));

    await expect(restoreSessionCore(options)).rejects.toBeInstanceOf(
      SessionArchivedError,
    );
    expect(bridge.loadSession).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('skips readRecentPromptTerminals on resume action', async () => {
    const bridge = fakeBridge();
    const { options } = buildCoreOptions(fakeRuntime(bridge), {
      action: 'resume',
    });

    const result = await restoreSessionCore(options);

    expect(result).toMatchObject({ kind: 'restored' });
    expect(mocks.hydrateSessionDisplayName).toHaveBeenCalledTimes(1);
    expect(mocks.readRecentPromptTerminals).not.toHaveBeenCalled();
  });
});
