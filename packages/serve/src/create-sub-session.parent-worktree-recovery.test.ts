/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import {
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
import { createParentWorktreeFixture } from './__tests__/create-parent-worktree-fixture.js';
import { restoreSessionCore } from './server/session-restore.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';

const chunkFor = (promptId: string, text: string): FakeEvent =>
  ({ ...chunk(text), promptId }) as FakeEvent;

async function expectPendingRetained(
  fixture: Awaited<ReturnType<typeof createParentWorktreeFixture>>,
): Promise<void> {
  const pending = () =>
    createFileSubSessionTaskRegistry({
      runtimeBaseDir: fixture.runtimeBaseDir,
      workspaceCwd: fixture.workspaceCwd,
      workspaceId: 'ws-parent-wt',
    }).loadParent(fixture.parentSessionId).pendingNotifications;
  await vi.waitFor(() => {
    expect(pending()).toHaveLength(1);
  });
}

describe('cold worktree parent completion delivery', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });

  it('restores a reaped worktree parent into its worktree before delivering completion and keeps subsequent active loads openable', async () => {
    const fixture = await createParentWorktreeFixture(createSubSessionLauncher);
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

  it('restores a cold worktree parent into its worktree during restart recovery redelivery after restorer app locals publish', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { deferRestorerAppLocals: true },
    );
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
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(fixture.fake.notifications).toEqual([]);
        expect(fixture.resumeSpy).not.toHaveBeenCalled();

        fixture.publishRestorerAppLocals();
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
    const fixtureA = await createParentWorktreeFixture(
      createSubSessionLauncher,
    );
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
        expect(fakeB.spawns).toHaveLength(1);
        expect(fakeB.prompts).toHaveLength(1);
        expect(fixtureA.fake.spawns).toEqual([]);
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
    const fixture = await createParentWorktreeFixture(createSubSessionLauncher);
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
            /parent worktree checkout is missing or inaccessible.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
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
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent sidecar is missing but recorded cwd is in a worktree (cwd sidecar)', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { cwdSidecarInWorktree: true },
    );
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
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent sidecar is invalid JSON', async () => {
    const fixture = await createParentWorktreeFixture(createSubSessionLauncher);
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
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed before resuming when the parent worktree sidecar is superseded or retained', async () => {
    const superseded = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { supersededBy: randomUUID() },
    );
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
            /superseded by a worktree reset.*cannot be delivered to the superseded parent and was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(superseded.resumeSpy).not.toHaveBeenCalled();
      expect(superseded.fake.notifications).toEqual([]);
      await expectPendingRetained(superseded);
    } finally {
      await superseded.cleanup();
    }

    stderrLines.length = 0;
    const retained = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { worktreeRemoved: { archiveKey: 'parent.worktree-snapshot.tar.gz' } },
    );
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
      await expectPendingRetained(retained);
    } finally {
      await retained.cleanup();
    }
  });

  it('fails closed when the workspace is untrusted or no worktree restorer is wired', async () => {
    const untrusted = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { isTrusted: () => false },
    );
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
      await expectPendingRetained(untrusted);
    } finally {
      await untrusted.cleanup();
    }

    stderrLines.length = 0;
    const unwired = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { wireRestorer: false },
    );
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
      await expectPendingRetained(unwired);
    } finally {
      await unwired.cleanup();
    }
  });

  it('cleans up and refuses delivery if the worktree sidecar mutates or execution cwd stays outside the worktree', async () => {
    const mutated = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { mutateSidecarDuringResume: true },
    );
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
      await expectPendingRetained(mutated);
    } finally {
      await mutated.cleanup();
    }

    stderrLines.length = 0;
    const outside = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { leaveEffectiveCwdOutsideWorktree: true },
    );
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
      await expectPendingRetained(outside);
    } finally {
      await outside.cleanup();
    }
  });

  it('detaches without killing an attached active parent outside its worktree', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        reapedParentAttached: true,
        reapedParentHasActivePrompt: true,
        reapedParentCurrentCwd: 'workspaceCwd',
      },
    );
    try {
      await fixture.launcher.launch({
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
      expect(fixture.fake.detaches).toContainEqual({
        sessionId: fixture.parentSessionId,
        clientId: 'recovery-client',
      });
      expect(fixture.fake.kills).toEqual([]);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('still resumes an ordinary non-worktree cold parent without requiring a worktree restorer', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { withWorktree: false, wireRestorer: false },
    );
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
