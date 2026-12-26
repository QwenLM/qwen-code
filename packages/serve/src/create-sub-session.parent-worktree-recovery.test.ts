/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeSession } from '@qwen-code/qwen-code-core';
import { createWorktreeSessionMarkerExclusive } from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  sessionCwdSidecarPath,
  writeSessionCwdSidecar,
} from '@qwen-code/qwen-code-core/services/session-cwd-sidecar.js';
import type { BridgeSessionExecutionSnapshot } from '@qwen-code/acp-bridge/bridgeTypes';

const { stderrLines } = vi.hoisted(() => ({
  stderrLines: [] as string[],
}));
vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: (line: string) => stderrLines.push(line),
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({
    updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
  }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

import {
  chunk,
  makeFakeBridge,
  turnComplete,
  type FakeEvent,
} from './__tests__/create-sub-session-fakes.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  createSubSessionWorktreeRestorer,
  restoreSessionCore,
} from './server/session-restore.js';
import { createRequestedSessionIdAdmission } from './session-id-admission.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';
import type { WorkspaceRuntime } from './workspace-registry.js';

const chunkFor = (promptId: string, text: string): FakeEvent =>
  ({ ...chunk(text), promptId }) as FakeEvent;

async function writeParentTranscript(
  service: SessionService,
  sessionId: string,
  cwd: string,
): Promise<void> {
  const transcriptPath = service.getSessionTranscriptPath(sessionId);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(
    transcriptPath,
    `${JSON.stringify({
      uuid: 'u-1',
      parentUuid: null,
      sessionId,
      timestamp: new Date().toISOString(),
      type: 'user',
      cwd,
      version: '1.0.0',
      message: { role: 'user', parts: [{ text: 'parent turn' }] },
    })}\n`,
    'utf8',
  );
}

async function createParentWorktreeFixture(options?: {
  withWorktree?: boolean;
  isTrusted?: () => boolean;
  wireRestorer?: boolean;
  supersededBy?: string;
  worktreeRemoved?: WorktreeSession['worktreeRemoved'];
  cwdSidecarInWorktree?: boolean;
  leaveEffectiveCwdOutsideWorktree?: boolean;
  mutateSidecarDuringResume?: boolean;
}) {
  const withWorktree = options?.withWorktree ?? true;
  const wireRestorer = options?.wireRestorer ?? true;
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), 'sub-parent-wt-')),
  );
  const workspaceCwd = path.join(root, 'workspace');
  const runtimeBaseDir = path.join(root, 'runtime');
  const worktreePath = path.join(workspaceCwd, '.qwen', 'worktrees', 'parent');
  await mkdir(workspaceCwd, { recursive: true });
  if (withWorktree) {
    await mkdir(worktreePath, { recursive: true });
  }
  const parentSessionId = randomUUID();
  const service = new SessionService(workspaceCwd, { runtimeBaseDir });
  await writeParentTranscript(
    service,
    parentSessionId,
    withWorktree ? worktreePath : workspaceCwd,
  );
  if (options?.cwdSidecarInWorktree) {
    expect(
      writeSessionCwdSidecar(
        sessionCwdSidecarPath(
          service.getChatsDirForArchiveState('active'),
          parentSessionId,
        ),
        worktreePath,
      ),
    ).toBe(true);
  }
  const sidecarPath = service.getWorktreeSessionPath(parentSessionId);
  let sidecarJson = '';
  if (withWorktree) {
    const sidecar: WorktreeSession = {
      slug: 'parent',
      worktreePath,
      worktreeBranch: 'worktree-parent',
      originalCwd: workspaceCwd,
      workspaceCwd,
      originalBranch: 'main',
      originalHeadCommit: 'a'.repeat(40),
      ...(options?.supersededBy !== undefined
        ? { supersededBy: options.supersededBy }
        : {}),
      ...(options?.worktreeRemoved !== undefined
        ? { worktreeRemoved: options.worktreeRemoved }
        : {}),
    };
    await writeWorktreeSession(sidecarPath, sidecar);
    await createWorktreeSessionMarkerExclusive(worktreePath, parentSessionId);
    sidecarJson = await readFile(sidecarPath, 'utf8');
  }

  const execution: BridgeSessionExecutionSnapshot = {
    workspaceCwd,
    effectiveCwd: workspaceCwd,
  };
  let releaseChildTurn: (() => void) | undefined;
  const childTurnReleased = new Promise<void>((resolve) => {
    releaseChildTurn = resolve;
  });

  const fake = makeFakeBridge({
    reapedParentSessionId: parentSessionId,
    defaultMode: 'default',
    sessionExecution: { [parentSessionId]: execution },
    events: (pid) => [chunkFor(pid, 'child done'), turnComplete(pid)],
    beforeResumeSession: async () => {
      if (options?.mutateSidecarDuringResume && withWorktree) {
        await writeFile(
          sidecarPath,
          JSON.stringify({
            ...JSON.parse(sidecarJson),
            worktreeBranch: 'worktree-mutated',
          }),
          'utf8',
        );
      }
    },
  });

  // Gate the child's event stream so the parent is guaranteed to be reaped
  // before the child settles (matching the real idle-reap timeline).
  const baseSubscribe = fake.bridge.subscribeEvents.bind(fake.bridge);
  fake.bridge.subscribeEvents = async function* (sessionId, subscribeOpts) {
    if (sessionId !== parentSessionId) {
      await childTurnReleased;
    }
    yield* baseSubscribe(sessionId, subscribeOpts);
  };

  fake.bridge.setSessionWorktree = vi.fn((id, worktree) => {
    if (id === parentSessionId && !options?.leaveEffectiveCwdOutsideWorktree) {
      Object.assign(execution, { effectiveCwd: worktree.path, worktree });
    }
  });

  const resumeSpy = vi.spyOn(fake.bridge, 'resumeSession');
  const archiveCoordinator = new SessionArchiveCoordinator();
  const admission = createRequestedSessionIdAdmission({
    archiveCoordinator,
    getBridges: () => [fake.bridge],
    getPersistenceTargets: () => [{ workspaceCwd, runtimeBaseDir }],
  });
  const reserveRestore = vi.spyOn(admission, 'reserveRestore');
  const runtime = {
    workspaceId: 'ws-parent-wt',
    workspaceCwd,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    env: {
      effectiveEnv: {
        ...process.env,
        QWEN_HOME: path.join(root, 'qwen-home'),
      },
    },
    bridge: fake.bridge,
    generationGuard: { assertOpen: vi.fn() },
  } as unknown as WorkspaceRuntime;

  const restorer = createSubSessionWorktreeRestorer({
    getRuntime: () => runtime,
    getArchiveCoordinator: () => archiveCoordinator,
    getAppLocals: () => ({ requestedSessionIdAdmission: admission }),
    daemonLog: undefined,
  });

  const launcher = createSubSessionLauncher({
    getBridge: () => fake.bridge,
    getArchiveCoordinator: () => archiveCoordinator,
    boundWorkspace: workspaceCwd,
    workspaceId: 'ws-parent-wt',
    runtimeBaseDir,
    notifySentCompletion: true,
    isTrusted: options?.isTrusted ?? (() => true),
    ...(wireRestorer ? { restoreColdWorktreeSession: restorer } : {}),
  });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const cleanup = async () => {
    releaseChildTurn?.();
    await launcher.stop();
    await rm(root, { recursive: true, force: true });
  };

  return {
    root,
    workspaceCwd,
    runtimeBaseDir,
    worktreePath,
    parentSessionId,
    service,
    sidecarPath,
    sidecarJson,
    execution,
    fake,
    resumeSpy,
    archiveCoordinator,
    admission,
    reserveRestore,
    runtime,
    restorer,
    launcher,
    releaseChildTurn: () => releaseChildTurn?.(),
    cleanup,
  };
}

describe('cold worktree parent completion delivery', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });

  it('restores a reaped worktree parent into its worktree before delivering completion and keeps subsequent active loads openable', async () => {
    const fixture = await createParentWorktreeFixture();
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(fixture.fake.notifications).toHaveLength(1);
      });

      expect(fixture.reserveRestore).toHaveBeenCalledWith(
        fixture.parentSessionId,
        expect.objectContaining({
          bridge: fixture.fake.bridge,
          workspaceCwd: fixture.workspaceCwd,
        }),
      );
      expect(fixture.resumeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          workspaceCwd: fixture.workspaceCwd,
          suppressWorktreeContextRestore: true,
        }),
      );
      const realWorktree = realpathSync(fixture.worktreePath);
      expect(fixture.fake.relocations).toEqual([
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          path: realWorktree,
        }),
      ]);
      expect(fixture.fake.bridge.setSessionWorktree).toHaveBeenCalledWith(
        fixture.parentSessionId,
        expect.objectContaining({
          slug: 'parent',
          path: realWorktree,
        }),
      );
      const changeIdx = fixture.fake.operations.indexOf(
        `change:${fixture.parentSessionId}`,
      );
      const notifyIdx = fixture.fake.operations.lastIndexOf(
        `notify:${fixture.parentSessionId}`,
      );
      expect(changeIdx).toBeGreaterThanOrEqual(0);
      expect(notifyIdx).toBeGreaterThan(changeIdx);

      // Simulate the restored parent pausing on ask_user_question (hasActivePrompt: true)
      // inside its restored worktree, then opening it from Web Shell via load.
      fixture.fake.bridge.loadSession = vi.fn(async () => ({
        sessionId: fixture.parentSessionId,
        workspaceCwd: fixture.workspaceCwd,
        attached: true,
        hasActivePrompt: true,
        currentCwd: fixture.execution.effectiveCwd,
        clientId: 'web-client-1',
        state: {},
      })) as typeof fixture.fake.bridge.loadSession;

      const loadOutcome = await restoreSessionCore({
        action: 'load',
        runtime: fixture.runtime,
        workspaceCwd: fixture.workspaceCwd,
        sessionId: fixture.parentSessionId,
        archiveCoordinator: fixture.archiveCoordinator,
        requestedSessionIdAdmission: fixture.admission,
        assertRuntimeGenerationOpen: () => {},
        daemonLog: undefined,
        materializeLiveConversationDirectory: undefined,
        historyPageSize: undefined,
        liveReplayMode: undefined,
        compactedReplayMode: undefined,
        clientId: 'web-client-1',
        approvalMode: undefined,
        restoreSource: {},
        isCancelled: () => false,
      });
      expect(loadOutcome.kind).toBe('restored');
      if (loadOutcome.kind === 'restored') {
        expect(loadOutcome.session.currentCwd).toBe(realWorktree);
        expect(loadOutcome.session.worktreeState).toBe('persisted-v1');
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('restores a cold worktree parent into its worktree during restart recovery redelivery', async () => {
    const fixture = await createParentWorktreeFixture();
    try {
      await fixture.launcher.stop();

      const writerRegistry = createFileSubSessionTaskRegistry({
        runtimeBaseDir: fixture.runtimeBaseDir,
        workspaceCwd: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
      });
      writerRegistry.recordPendingNotification(fixture.parentSessionId, {
        recordId: 'rec-1',
        taskId: 'sub-restart-1',
        target: {
          sessionId: 'sub-restart-1',
          workspaceCwd: fixture.workspaceCwd,
        },
        notification: {
          displayText: 'Sub-session completed.',
          modelText:
            '<task-notification><status>completed</status></task-notification>',
          taskId: 'sub-restart-1',
          status: 'completed',
          kind: 'agent',
        },
        createdAt: Date.now(),
      });

      const restartedLauncher = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        restoreColdWorktreeSession: fixture.restorer,
      });
      try {
        await vi.waitFor(() => {
          expect(fixture.fake.notifications).toHaveLength(1);
        });
        expect(fixture.fake.relocations).toEqual([
          expect.objectContaining({
            sessionId: fixture.parentSessionId,
            path: realpathSync(fixture.worktreePath),
          }),
        ]);
        const readerRegistry = createFileSubSessionTaskRegistry({
          runtimeBaseDir: fixture.runtimeBaseDir,
          workspaceCwd: fixture.workspaceCwd,
          workspaceId: 'ws-parent-wt',
        });
        await vi.waitFor(() => {
          expect(
            readerRegistry.hasPendingNotification(
              fixture.parentSessionId,
              'rec-1',
              'sub-restart-1',
            ),
          ).toBe(false);
        });
      } finally {
        await restartedLauncher.stop();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('restores a cold worktree parent in workspace A when a cross-workspace sub-session completes in workspace B', async () => {
    const fixtureA = await createParentWorktreeFixture();
    const rootB = await realpath(
      await mkdtemp(path.join(tmpdir(), 'sub-cross-ws-b-')),
    );
    try {
      await fixtureA.launcher.stop();
      const fakeB = makeFakeBridge({
        defaultMode: 'default',
        events: (pid) => [chunkFor(pid, 'remote done'), turnComplete(pid)],
      });
      const launcherB = createSubSessionLauncher({
        getBridge: () => fakeB.bridge,
        boundWorkspace: rootB,
        isTrusted: () => true,
      });
      const launcherA = createSubSessionLauncher({
        getBridge: () => fixtureA.fake.bridge,
        getArchiveCoordinator: () => fixtureA.archiveCoordinator,
        boundWorkspace: fixtureA.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixtureA.runtimeBaseDir,
        isTrusted: () => true,
        restoreColdWorktreeSession: fixtureA.restorer,
        resolveWorkspace: () => ({
          kind: 'found',
          launcher: launcherB,
          workspaceId: 'ws-b',
          workspaceCwd: rootB,
          workspaceGeneration: 'gen-b',
          assertCurrent: () => {},
        }),
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await launcherA.launch({
          prompt: 'cross-workspace work',
          completion: 'sent',
          callerSessionId: fixtureA.parentSessionId,
          workspace: rootB,
          workspaceGeneration: 'gen-b',
        });
        await vi.waitFor(() => {
          expect(fixtureA.fake.notifications).toHaveLength(1);
        });
        expect(fixtureA.fake.relocations).toEqual([
          expect.objectContaining({
            sessionId: fixtureA.parentSessionId,
            path: realpathSync(fixtureA.worktreePath),
          }),
        ]);
      } finally {
        await launcherA.stop();
        await launcherB.stop();
      }
    } finally {
      await fixtureA.cleanup();
      await rm(rootB, { recursive: true, force: true });
    }
  });

  it('fails closed when the parent worktree checkout is missing and preserves the pending notification', async () => {
    const fixture = await createParentWorktreeFixture();
    try {
      await rm(fixture.worktreePath, { recursive: true, force: true });
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /Completion was not delivered to the main workspace/i.test(line),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expect(lstat(fixture.worktreePath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(await readFile(fixture.sidecarPath, 'utf8')).toBe(
        fixture.sidecarJson,
      );
      const registry = createFileSubSessionTaskRegistry({
        runtimeBaseDir: fixture.runtimeBaseDir,
        workspaceCwd: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
      });
      expect(
        registry.loadParent(fixture.parentSessionId).pendingNotifications,
      ).toHaveLength(1);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent sidecar is missing but recorded cwd is in a worktree', async () => {
    const fixture = await createParentWorktreeFixture({
      cwdSidecarInWorktree: true,
    });
    try {
      await rm(fixture.sidecarPath);
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /worktree state is missing or invalid.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent sidecar is invalid JSON', async () => {
    const fixture = await createParentWorktreeFixture();
    try {
      await writeFile(fixture.sidecarPath, '{not-json', 'utf8');
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /worktree state is invalid.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent worktree sidecar is superseded or retained', async () => {
    const superseded = await createParentWorktreeFixture({
      supersededBy: randomUUID(),
    });
    try {
      await superseded.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: superseded.parentSessionId,
      });
      superseded.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /superseded by a worktree reset.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(superseded.resumeSpy).not.toHaveBeenCalled();
      expect(superseded.fake.notifications).toEqual([]);
    } finally {
      await superseded.cleanup();
    }

    stderrLines.length = 0;
    const retained = await createParentWorktreeFixture({
      worktreeRemoved: { archiveKey: 'parent.worktree-snapshot.tar.gz' },
    });
    try {
      await retained.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: retained.parentSessionId,
      });
      retained.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /retained worktree snapshot.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(retained.resumeSpy).not.toHaveBeenCalled();
      expect(retained.fake.notifications).toEqual([]);
    } finally {
      await retained.cleanup();
    }
  });

  it('fails closed when the workspace is untrusted or no worktree restorer is wired', async () => {
    const untrusted = await createParentWorktreeFixture({
      isTrusted: () => false,
    });
    try {
      await untrusted.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: untrusted.parentSessionId,
      });
      untrusted.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /not trusted.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(untrusted.resumeSpy).not.toHaveBeenCalled();
      expect(untrusted.fake.notifications).toEqual([]);
    } finally {
      await untrusted.cleanup();
    }

    stderrLines.length = 0;
    const unwired = await createParentWorktreeFixture({ wireRestorer: false });
    try {
      await unwired.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: unwired.parentSessionId,
      });
      unwired.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /Open the parent worktree session.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(unwired.resumeSpy).not.toHaveBeenCalled();
      expect(unwired.fake.notifications).toEqual([]);
    } finally {
      await unwired.cleanup();
    }
  });

  it('cleans up and refuses delivery if the worktree sidecar mutates or execution cwd stays outside the worktree', async () => {
    const mutated = await createParentWorktreeFixture({
      mutateSidecarDuringResume: true,
    });
    try {
      await mutated.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: mutated.parentSessionId,
      });
      mutated.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /worktree state changed during completion delivery/i.test(line),
          ),
        ).toBe(true);
      });
      expect(mutated.fake.notifications).toEqual([]);
      expect(mutated.fake.kills).toContain(mutated.parentSessionId);
    } finally {
      await mutated.cleanup();
    }

    stderrLines.length = 0;
    const outside = await createParentWorktreeFixture({
      leaveEffectiveCwdOutsideWorktree: true,
    });
    try {
      await outside.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: outside.parentSessionId,
      });
      outside.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /has not restored its worktree directory.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(outside.fake.notifications).toEqual([]);
      expect(outside.fake.kills).toContain(outside.parentSessionId);
    } finally {
      await outside.cleanup();
    }
  });

  it('refuses delivery without killing an active parent when restore rejects with Active session is outside its worktree', async () => {
    const fixture = await createParentWorktreeFixture({ wireRestorer: false });
    try {
      await fixture.launcher.stop();
      const guardedLauncher = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        restoreColdWorktreeSession: async () => {
          throw new Error('Active session is outside its worktree');
        },
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await guardedLauncher.launch({
          prompt: 'background work',
          completion: 'sent',
          callerSessionId: fixture.parentSessionId,
        });
        fixture.releaseChildTurn();

        await vi.waitFor(() => {
          expect(
            stderrLines.some((line) =>
              /parent session could not be relocated into its worktree.*Completion was not delivered to the main workspace/i.test(
                line,
              ),
            ),
          ).toBe(true);
        });
        expect(fixture.fake.notifications).toEqual([]);
        expect(fixture.fake.kills).toEqual([]);
      } finally {
        await guardedLauncher.stop();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it('still resumes an ordinary non-worktree cold parent without requiring a worktree restorer', async () => {
    const fixture = await createParentWorktreeFixture({
      withWorktree: false,
      wireRestorer: false,
    });
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(fixture.fake.notifications).toHaveLength(1);
      });
      expect(fixture.resumeSpy).toHaveBeenCalledWith({
        sessionId: fixture.parentSessionId,
        workspaceCwd: fixture.workspaceCwd,
      });
    } finally {
      await fixture.cleanup();
    }
  });
});
