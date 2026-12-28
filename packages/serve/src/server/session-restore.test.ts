/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sessionFollowupSidecarPathForTranscript,
  writeSessionFollowupSidecar,
} from '@qwen-code/qwen-code-core/services/session-followup-sidecar.js';
import type { SessionArchiveCoordinator } from './session-archive.js';
import type { RequestedSessionIdAdmission } from '../session-id-admission.js';
import type { WorkspaceRuntime } from '../workspace-registry.js';
import type { WorkspaceRuntimeProvenance } from '../managed-scratch-workspace.js';
import {
  createSubSessionWorktreeRestorerFactory,
  restoreSessionCore,
  restoreSessionForFollowUp,
} from './session-restore.js';

// These cases drive the core directly rather than through supertest. The
// route-level suite records why: an HTTP disconnect assertion depends on
// Node's close-event timing and is flaky in CI. The cancellation predicate is
// the seam the extraction introduced, so it can be flipped deterministically
// here — which is the only way to pin the two cleanup arms and the telemetry
// sink that the HTTP oracle passes with mutated.
const mocks = vi.hoisted(() => ({
  readWorktreeSessionStrict: vi.fn(),
  resolveSessionIdForRestore: vi.fn(),
  assertSessionRestorable: vi.fn(),
  readLoadableLiveConversationMetadata: vi.fn(),
  reconcileDanglingPromptTerminals: vi.fn(),
  readDanglingPromptReconciliationTarget: vi.fn(),
  readRecentPromptTerminals: vi.fn(),
  sessionService: {
    getWorktreeSessionPath: vi.fn((id: string) => `/store/${id}.worktree.json`),
    readCreationMetadata: vi.fn(),
    getSessionTranscriptPath: vi.fn((id: string) => `/store/${id}.jsonl`),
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

const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const WORKSPACE_CWD = '/ws';

function restoredSession() {
  return {
    sessionId: SESSION_ID,
    clientId: 'client-1',
    attached: false,
    hasActivePrompt: false,
    currentCwd: undefined as string | undefined,
  };
}

function fakeBridge(overrides: Record<string, unknown> = {}) {
  return {
    loadSession: vi.fn(async () => restoredSession()),
    resumeSession: vi.fn(async () => restoredSession()),
    detachClient: vi.fn(async () => {}),
    killSession: vi.fn(async () => {}),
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

function fakeAdmission() {
  const release = vi.fn();
  const admission = {
    reserveRestore: vi.fn(() => ({ release })),
  } as unknown as RequestedSessionIdAdmission;
  return { admission, release };
}

type CoreOptions = Parameters<typeof restoreSessionCore>[0];

function coreOptions(
  runtime: WorkspaceRuntime,
  overrides: Partial<CoreOptions> = {},
) {
  const { admission, release } = fakeAdmission();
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

/** Lets every pending microtask run; a bare `await null` samples too early. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (predicate()) return;
    await flush();
  }
  throw new Error('condition never became true');
}

beforeEach(() => {
  vi.clearAllMocks();
  // A missing sidecar keeps the reconcile a no-op, so these cases observe the
  // cancellation arms rather than the worktree classification rules.
  mocks.readWorktreeSessionStrict.mockResolvedValue({ state: 'missing' });
  mocks.resolveSessionIdForRestore.mockResolvedValue(undefined);
  mocks.assertSessionRestorable.mockResolvedValue(undefined);
  mocks.readLoadableLiveConversationMetadata.mockResolvedValue({});
  mocks.reconcileDanglingPromptTerminals.mockResolvedValue(undefined);
  mocks.readDanglingPromptReconciliationTarget.mockResolvedValue(undefined);
  mocks.readRecentPromptTerminals.mockResolvedValue([]);
  mocks.sessionService.readCreationMetadata.mockResolvedValue({});
  mocks.sessionService.getWorktreeSessionPath.mockImplementation(
    (id: string) => `/store/${id}.worktree.json`,
  );
});

describe('restoreSessionCore', () => {
  it('forwards the pre-read promptReconciliationTarget into bridge.loadSession', async () => {
    const target = {
      v: 1 as const,
      promptId: 'dangling-target',
      at: 42,
      tailUuid: 'u-tail',
      latestOtherTerminalAt: 10,
      wedgedOtherTerminal: false,
    };
    mocks.readDanglingPromptReconciliationTarget.mockResolvedValueOnce(target);
    const loadSession = vi.fn(async () => restoredSession());
    const bridge = fakeBridge({ loadSession });

    const { options } = coreOptions(fakeRuntime(bridge));
    await restoreSessionCore(options);

    expect(loadSession).toHaveBeenCalledWith(
      expect.objectContaining({ promptReconciliationTarget: target }),
    );
  });

  it('forwards the cold verdict through the genuine deferred reconciliation arm', async () => {
    const verdict = {
      v: 1 as const,
      promptId: 'dangling',
      at: 1,
      latestOtherTerminalAt: 0,
      wedgedOtherTerminal: false,
      outcome: 'completed' as const,
    };
    const fireDeferred = vi.fn(() => false);
    const loadSession = vi.fn(async () =>
      Object.defineProperty(restoredSession(), 'promptTerminalReconciliation', {
        value: verdict,
        enumerable: false,
      }),
    );
    const bridge = fakeBridge({
      loadSession,
      fireDeferredRestoreAskUserQuestionPrompt: fireDeferred,
      discardDeferredRestoreAskUserQuestionPrompt: vi.fn(() => {}),
    });

    const { options } = coreOptions(fakeRuntime(bridge), {
      restoreSource: { sourceType: 'channel', sourceId: 'channel-1' },
    });
    await restoreSessionCore(options);

    expect(loadSession).toHaveBeenCalledWith(
      expect.objectContaining({ suppressWorktreeContextRestore: true }),
    );
    expect(fireDeferred).toHaveBeenCalledTimes(1);
    expect(mocks.reconcileDanglingPromptTerminals).toHaveBeenCalledTimes(1);
    expect(fireDeferred.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reconcileDanglingPromptTerminals.mock.invocationCallOrder[0]!,
    );
    expect(
      mocks.reconcileDanglingPromptTerminals.mock.calls.map((call) =>
        call.slice(1),
      ),
    ).toEqual([[SESSION_ID, verdict]]);
  });

  const strictSidecar = () =>
    ({
      state: 'valid',
      session: {
        workspaceCwd: WORKSPACE_CWD,
        originalCwd: WORKSPACE_CWD,
        worktreePath: `${WORKSPACE_CWD}/.qwen/worktrees/task`,
        worktreeBranch: 'worktree-task',
        slug: 'task',
      },
    }) as const;
  const legacySidecar = () =>
    ({
      state: 'valid',
      session: {
        originalCwd: WORKSPACE_CWD,
        worktreePath: `${WORKSPACE_CWD}/.qwen/worktrees/task`,
        worktreeBranch: 'worktree-task',
        slug: 'task',
      },
    }) as const;

  it.each(['missing', 'legacy'] as const)(
    'discards a cold restore when its strict worktree sidecar becomes %s',
    async (state) => {
      // Pre-read, then the read under the ownership lock: both strict.
      mocks.readWorktreeSessionStrict
        .mockResolvedValueOnce(strictSidecar())
        .mockResolvedValueOnce(strictSidecar())
        .mockResolvedValue(
          state === 'missing' ? { state: 'missing' } : legacySidecar(),
        );
      const bridge = fakeBridge({
        fireDeferredRestoreAskUserQuestionPrompt: vi.fn(),
        discardDeferredRestoreAskUserQuestionPrompt: vi.fn(),
      });
      const { options, release } = coreOptions(fakeRuntime(bridge));

      await expect(restoreSessionCore(options)).rejects.toThrow(
        /Worktree sidecar .* during restore/,
      );
      expect(bridge.loadSession).toHaveBeenCalledWith(
        expect.objectContaining({ deferAutomaticWorkUntilCwdRestore: true }),
      );
      expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
        requireZeroAttaches: true,
      });
      expect(bridge.changeSessionCwd).not.toHaveBeenCalled();
      expect(
        bridge.fireDeferredRestoreAskUserQuestionPrompt,
      ).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    },
  );

  it('keeps the lock-free legacy path when the locked read is already legacy', async () => {
    // A reset or transfer can replace a strict sidecar while the restore
    // waits for the ownership lock. The locked read is authoritative: a
    // legacy record there never earned the automatic-work hold, so the
    // restore must not disarm it with a failure the older path tolerated.
    mocks.readWorktreeSessionStrict
      .mockResolvedValueOnce(strictSidecar())
      .mockResolvedValueOnce(legacySidecar())
      .mockResolvedValue(legacySidecar());
    const bridge = fakeBridge({
      fireDeferredRestoreAskUserQuestionPrompt: vi.fn(),
      discardDeferredRestoreAskUserQuestionPrompt: vi.fn(),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge));

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(bridge.loadSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ deferAutomaticWorkUntilCwdRestore: true }),
    );
    expect(bridge.killSession).not.toHaveBeenCalled();
    expect(bridge.changeSessionCwd).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('returns the restored session and releases the reservation', async () => {
    const bridge = fakeBridge();
    const { options, release } = coreOptions(fakeRuntime(bridge));

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(bridge.loadSession).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  describe('restored follow-up suggestion', () => {
    const STORAGE_ID = '11111111-2222-4333-8444-55555555555A';
    let dir: string;

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-restore-followup-'));
      const transcriptPath = path.join(dir, `${STORAGE_ID}.jsonl`);
      fs.writeFileSync(
        transcriptPath,
        `${JSON.stringify({
          type: 'system',
          subtype: 'turn_result',
          systemPayload: {
            promptId: 'dp-1',
            state: 'completed',
            stopReason: 'end_turn',
          },
        })}\n`,
      );
      writeSessionFollowupSidecar(
        sessionFollowupSidecarPathForTranscript(transcriptPath),
        {
          sessionId: STORAGE_ID,
          promptId: `${STORAGE_ID}########1`,
          daemonPromptId: 'dp-1',
          suggestion: 'Run the tests',
          suggestions: [],
          updatedAt: Date.now(),
        },
      );
      mocks.resolveSessionIdForRestore.mockResolvedValue(STORAGE_ID);
      mocks.sessionService.getSessionTranscriptPath.mockImplementation(
        (id: string) => path.join(dir, `${id}.jsonl`),
      );
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    function restoredSessionOf(
      result: Awaited<ReturnType<typeof restoreSessionCore>>,
    ): Record<string, unknown> {
      if (result.kind !== 'restored') throw new Error(`got ${result.kind}`);
      return result.session as unknown as Record<string, unknown>;
    }

    it('attaches the suggestion keyed to the transport id on an idle load with a different storage id', async () => {
      const { options } = coreOptions(fakeRuntime(fakeBridge()));

      const result = await restoreSessionCore(options);

      expect(result.kind).toBe('restored');
      expect(restoredSessionOf(result)['followupSuggestion']).toEqual({
        sessionId: SESSION_ID,
        promptId: `${STORAGE_ID}########1`,
        daemonPromptId: 'dp-1',
        suggestion: 'Run the tests',
      });
      expect(
        mocks.sessionService.getSessionTranscriptPath,
      ).toHaveBeenCalledWith(STORAGE_ID);
    });

    it('omits the suggestion when the restored session has an active prompt', async () => {
      const bridge = fakeBridge({
        loadSession: vi.fn(async () => ({
          ...restoredSession(),
          hasActivePrompt: true,
        })),
      });
      const { options } = coreOptions(fakeRuntime(bridge));

      const result = await restoreSessionCore(options);

      expect(result.kind).toBe('restored');
      expect(restoredSessionOf(result)).not.toHaveProperty(
        'followupSuggestion',
      );
    });

    it('omits the suggestion on resume', async () => {
      const { options } = coreOptions(fakeRuntime(fakeBridge()), {
        action: 'resume',
      });

      const result = await restoreSessionCore(options);

      expect(result.kind).toBe('restored');
      expect(restoredSessionOf(result)).not.toHaveProperty(
        'followupSuggestion',
      );
    });
  });

  it('cancels before the worktree reconcile without awaiting the cleanup', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let killStarted = false;
    let killFinished = false;
    const bridge = fakeBridge({
      killSession: vi.fn(async () => {
        killStarted = true;
        await gate;
        killFinished = true;
      }),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge), {
      isCancelled: () => true,
    });

    const result = await restoreSessionCore(options);

    expect(result).toEqual({ kind: 'cancelled' });
    // One sidecar read only: the pre-restore read. The reconcile never ran,
    // which is what places this arm before it rather than after.
    expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(1);
    expect(killStarted).toBe(true);
    // `void cleanupRestoredSession()` — the caller is not held for the kill.
    expect(killFinished).toBe(false);
    expect(release).toHaveBeenCalledTimes(1);

    openGate();
    await until(() => killFinished);
  });

  it('cancels after the worktree reconcile and awaits the cleanup', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let killStarted = false;
    let killFinished = false;
    const bridge = fakeBridge({
      killSession: vi.fn(async () => {
        killStarted = true;
        await gate;
        killFinished = true;
      }),
    });
    // Flip on the reconcile's own sidecar read rather than on a call ordinal:
    // the boundary being pinned is "the reconcile has run", so reordering the
    // two predicate calls must not be able to satisfy this fixture.
    const { options, release } = coreOptions(fakeRuntime(bridge), {
      isCancelled: () => mocks.readWorktreeSessionStrict.mock.calls.length >= 2,
    });

    let settled = false;
    const pending = restoreSessionCore(options).then((r) => {
      settled = true;
      return r;
    });
    await until(() => killStarted);

    // Two sidecar reads: the pre-restore read and the reconcile's own read.
    expect(mocks.readWorktreeSessionStrict).toHaveBeenCalledTimes(2);
    // `await cleanupRestoredSession()` — the core must not settle first.
    expect(settled).toBe(false);
    expect(killFinished).toBe(false);

    openGate();
    const result = await pending;

    expect(result).toEqual({ kind: 'cancelled' });
    expect(killFinished).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it.each(['cancellation', 'bridge failure'] as const)(
    'releases inherited worktree ownership on %s',
    async (outcome) => {
      mocks.readWorktreeSessionStrict.mockResolvedValue(strictSidecar());
      const handoffRelease = vi.fn();
      const bridge = fakeBridge({
        ...(outcome === 'bridge failure'
          ? {
              loadSession: vi.fn(async () => {
                throw new Error('bridge exploded');
              }),
            }
          : {}),
      });
      const { options, release } = coreOptions(fakeRuntime(bridge), {
        isCancelled: () => outcome === 'cancellation',
        worktreeRestoreHandoff: {
          worktreeKey: strictSidecar().session.worktreePath,
          release: handoffRelease,
        },
      });

      if (outcome === 'cancellation') {
        await expect(restoreSessionCore(options)).resolves.toEqual({
          kind: 'cancelled',
        });
        expect(bridge.killSession).toHaveBeenCalledWith(SESSION_ID, {
          requireZeroAttaches: true,
        });
      } else {
        await expect(restoreSessionCore(options)).rejects.toThrow(
          'bridge exploded',
        );
      }
      expect(handoffRelease).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it('publishes the resolved workspace once for an internal runtime', async () => {
    const bridge = fakeBridge();
    const onWorkspaceResolved = vi.fn();
    mocks.resolveSessionIdForRestore.mockResolvedValue(SESSION_ID);
    mocks.assertSessionRestorable.mockResolvedValue({ kind: 'workspace' });
    const { options } = coreOptions(fakeRuntime(bridge, 'live-conversation'), {
      onWorkspaceResolved,
      materializeLiveConversationDirectory: async () => '/ws/live/1',
    });

    const result = await restoreSessionCore(options);

    expect(result.kind).toBe('restored');
    expect(onWorkspaceResolved).toHaveBeenCalledTimes(1);
    expect(onWorkspaceResolved).toHaveBeenCalledWith(WORKSPACE_CWD);
  });

  it('releases the reservation when the bridge restore fails', async () => {
    const bridge = fakeBridge({
      loadSession: vi.fn(async () => {
        throw new Error('bridge exploded');
      }),
    });
    const { options, release } = coreOptions(fakeRuntime(bridge));

    await expect(restoreSessionCore(options)).rejects.toThrow(
      'bridge exploded',
    );

    expect(release).toHaveBeenCalledTimes(1);
  });

  it('restores a follow-up through resume with child worktree context suppressed', async () => {
    const bridge = fakeBridge({
      fireDeferredRestoreAskUserQuestionPrompt: vi.fn(() => false),
      discardDeferredRestoreAskUserQuestionPrompt: vi.fn(() => {}),
    });
    const { admission, release } = fakeAdmission();
    const session = await restoreSessionForFollowUp({
      runtime: fakeRuntime(bridge),
      workspaceCwd: WORKSPACE_CWD,
      sessionId: SESSION_ID,
      archiveCoordinator,
      requestedSessionIdAdmission: admission,
      assertRuntimeGenerationOpen: undefined,
      daemonLog: undefined,
      materializeLiveConversationDirectory: undefined,
    });

    expect(session).toMatchObject({ sessionId: SESSION_ID });
    expect(bridge.loadSession).not.toHaveBeenCalled();
    expect(bridge.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        workspaceCwd: WORKSPACE_CWD,
        suppressWorktreeContextRestore: true,
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('leaves deferred recovered shell reports unacked in restoreSessionCore', async () => {
    const ackRecoveredShells = vi.fn(async () => {});
    const bridge = fakeBridge({ ackRecoveredShells });
    const { options } = coreOptions(fakeRuntime(bridge));
    await expect(restoreSessionCore(options)).resolves.toMatchObject({
      kind: 'restored',
    });
    expect(ackRecoveredShells).not.toHaveBeenCalled();
  });

  it('binds daemon app locals and runtime in createSubSessionWorktreeRestorerFactory', async () => {
    const bridge = fakeBridge({
      fireDeferredRestoreAskUserQuestionPrompt: vi.fn(() => false),
      discardDeferredRestoreAskUserQuestionPrompt: vi.fn(() => {}),
    });
    const { admission, release } = fakeAdmission();
    let app: { locals?: Record<string, unknown> } | undefined = undefined;
    let runtime: WorkspaceRuntime | undefined = undefined;
    const factory = createSubSessionWorktreeRestorerFactory({
      getApp: () => app,
      daemonLog: undefined,
    });
    const restore = factory.createRestorer(() => runtime);

    expect(factory.getArchiveCoordinator()).toBeUndefined();
    await expect(
      restore({ sessionId: SESSION_ID, workspaceCwd: WORKSPACE_CWD }),
    ).rejects.toThrow(/starting/i);

    app = {
      locals: {
        sessionArchiveCoordinator: archiveCoordinator,
        requestedSessionIdAdmission: admission,
      },
    };
    runtime = fakeRuntime(bridge);
    expect(factory.getArchiveCoordinator()).toBe(archiveCoordinator);

    const session = await restore({
      sessionId: SESSION_ID,
      workspaceCwd: WORKSPACE_CWD,
    });
    expect(session).toMatchObject({ sessionId: SESSION_ID });
    expect(bridge.resumeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: SESSION_ID,
        workspaceCwd: WORKSPACE_CWD,
        suppressWorktreeContextRestore: true,
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);
  });
});
