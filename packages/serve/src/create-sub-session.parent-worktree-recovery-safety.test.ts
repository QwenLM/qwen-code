/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
} from 'node:fs/promises';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { INVALID_WORKTREE_ROOT_SENTINEL } from './server/worktree-root.js';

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

import { createParentWorktreeFixture } from './__tests__/create-parent-worktree-fixture.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';

type Fixture = Awaited<ReturnType<typeof createParentWorktreeFixture>>;

function recordPending(
  fixture: Fixture,
  recordId = 'rec-1',
  taskId = 'sub-restart-1',
) {
  const registry = createFileSubSessionTaskRegistry({
    runtimeBaseDir: fixture.runtimeBaseDir,
    workspaceCwd: fixture.workspaceCwd,
    workspaceId: 'ws-parent-wt',
  });
  registry.recordPendingNotification(fixture.parentSessionId, {
    recordId,
    taskId,
    target: { sessionId: taskId, workspaceCwd: fixture.workspaceCwd },
    notification: {
      displayText: 'Sub-session completed.',
      modelText:
        '<task-notification><status>completed</status></task-notification>',
      taskId,
      status: 'completed',
      kind: 'agent',
    },
    createdAt: Date.now(),
  });
  return registry;
}

function pendingNotifications(fixture: Fixture) {
  return createFileSubSessionTaskRegistry({
    runtimeBaseDir: fixture.runtimeBaseDir,
    workspaceCwd: fixture.workspaceCwd,
    workspaceId: 'ws-parent-wt',
  }).loadParent(fixture.parentSessionId).pendingNotifications;
}

async function expectPendingRetained(fixture: Fixture): Promise<void> {
  await vi.waitFor(() => {
    expect(pendingNotifications(fixture)).toHaveLength(1);
  });
}

describe('cold worktree parent recovery safety coverage', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });

  it('defers startup redelivery until isRecoveryReady reports the runtime app is published', async () => {
    const fixture = await createParentWorktreeFixture(createSubSessionLauncher);
    let restarted: ReturnType<typeof createSubSessionLauncher> | undefined;
    try {
      await fixture.launcher.stop();
      const registry = recordPending(fixture);
      let ready = false;
      let worktreeRootReads = 0;
      restarted = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        getWorktreeRoot: () => {
          worktreeRootReads += 1;
          return undefined;
        },
        restoreColdWorktreeSession: fixture.restorer,
        isRecoveryReady: () => ready,
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(worktreeRootReads).toBe(0);
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(
        registry.hasPendingNotification(
          fixture.parentSessionId,
          'rec-1',
          'sub-restart-1',
        ),
      ).toBe(true);

      ready = true;
      await vi.waitFor(() => {
        expect(fixture.fake.notifications).toHaveLength(1);
      });
      expect(worktreeRootReads).toBeGreaterThanOrEqual(1);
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
      await restarted?.stop();
      await fixture.cleanup();
    }
  });

  it('preserves persisted creation metadata when resuming a cold non-worktree parent', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        withWorktree: false,
        wireRestorer: false,
        creationMetadata: {
          parentSessionId: 'grandparent-session',
          sourceType: 'sub_session',
          sourceId: 'parent-source',
        },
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
        expect(fixture.fake.notifications).toHaveLength(1);
      });
      expect(fixture.resumeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          workspaceCwd: fixture.workspaceCwd,
          parentSessionId: 'grandparent-session',
          sourceType: 'sub_session',
          sourceId: 'parent-source',
        }),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed when the cold parent session is archived', async () => {
    const fixture = await createParentWorktreeFixture(createSubSessionLauncher);
    try {
      const archiveDir = fixture.service.getChatsDirForArchiveState('archived');
      await mkdir(archiveDir, { recursive: true });
      await rename(
        fixture.service.getSessionTranscriptPath(fixture.parentSessionId),
        path.join(archiveDir, `${fixture.parentSessionId}.jsonl`),
      );
      await rename(
        fixture.sidecarPath,
        path.join(archiveDir, `${fixture.parentSessionId}.worktree.json`),
      );
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(stderrLines.join('\n')).toMatch(
          /is archived\. Unarchive it before delivering completion/i,
        );
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('logs a terminal startup redelivery refusal once for a superseded parent', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { supersededBy: randomUUID() },
    );
    let restarted: ReturnType<typeof createSubSessionLauncher> | undefined;
    try {
      await fixture.launcher.stop();
      recordPending(fixture);
      restarted = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        restoreColdWorktreeSession: fixture.restorer,
      });
      const redeliveryFailures = () =>
        stderrLines.filter((line) =>
          line.includes(
            'could not redeliver a completed sub-session notification',
          ),
        );
      await vi.waitFor(() => {
        expect(redeliveryFailures()).toHaveLength(1);
      });
      const line = redeliveryFailures()[0]!;
      expect(line).toMatch(
        /cannot be delivered to the superseded parent and was not delivered to the main workspace/i,
      );
      expect(line).not.toMatch(/it will be retried after the daemon restarts/i);
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(redeliveryFailures()).toHaveLength(1);
      expect(fixture.fake.notifications).toEqual([]);
      expect(
        pendingNotifications(fixture).map((entry) => entry.recordId),
      ).toEqual(['rec-1']);
    } finally {
      await restarted?.stop();
      await fixture.cleanup();
    }
  });

  it('rejects invalid worktree.root settings for a cold worktree parent', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        transcriptCwdInWorktree: true,
        getWorktreeRoot: () => INVALID_WORKTREE_ROOT_SENTINEL,
      },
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
        expect(stderrLines.join('\n')).toMatch(
          /workspace worktree\.root setting is invalid or unreadable.*it will be retried after the daemon restarts/i,
        );
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed for a Harness-only worktree session with no sidecar', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { storage: 'harness', transcriptCwdInWorktree: true },
    );
    try {
      await expect(
        lstat(fixture.service.getChatsDirForArchiveState('active')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await lstat(fixture.service.getHarnessProjectDir())).toBeDefined();
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(stderrLines.join('\n')).toMatch(
          /worktree state is missing or invalid.*Completion was not delivered to the main workspace/i,
        );
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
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

  it('uses the transcript head cwd fallback when the cwd sidecar is absent', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { transcriptCwdInWorktree: true },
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

  it('classifies a recorded cwd under a custom worktree root when the sidecar is missing', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { customWorktreeRoot: true, transcriptCwdInWorktree: true },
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
        expect(stderrLines.join('\n')).toMatch(
          /worktree state is missing or invalid.*Completion was not delivered to the main workspace/i,
        );
      });
      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.notifications).toEqual([]);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('restores a cold worktree parent when custom worktree.root is configured for both launcher and restorer runtime', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { customWorktreeRoot: true, transcriptCwdInWorktree: true },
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
      expect(fixture.fake.relocations).toEqual([
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          path: fixture.worktreePath,
        }),
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed when the parent worktree ownership marker is missing', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { marker: 'missing' },
    );
    try {
      await expect(lstat(fixture.markerPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /worktree ownership marker for session .* is missing.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expect(lstat(fixture.markerPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('fails closed when the parent worktree ownership marker belongs to a foreign session', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { marker: 'foreign' },
    );
    try {
      const markerBefore = await readFile(fixture.markerPath, 'utf8');
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /ownership marker is invalid or belongs to another session.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      expect(await readFile(fixture.markerPath, 'utf8')).toBe(markerBefore);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when a non-worktree cold parent reports a worktree snapshot with cwd outside it', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { withWorktree: false, wireRestorer: false },
    );
    try {
      await mkdir(fixture.worktreePath, { recursive: true });
      fixture.execution.worktree = {
        slug: 'parent',
        path: fixture.worktreePath,
        branch: 'worktree-parent',
      };
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /has not restored its worktree directory.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when an ordinary parent gains a sidecar while resume is in flight', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { withWorktree: false, createSidecarDuringResume: true },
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
            /worktree state changed during completion delivery/i.test(line),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when the no-persisted-sessions branch sees a sidecar appear during resume', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        withWorktree: false,
        storage: 'none',
        wireRestorer: false,
        createSidecarDuringResume: true,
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
        expect(stderrLines.join('\n')).toMatch(
          /worktree state changed during completion delivery/i,
        );
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('direct-resumes an ordinary cold parent when no persisted chats, archive or Harness directories exist', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { withWorktree: false, storage: 'none', wireRestorer: false },
    );
    try {
      await expect(
        lstat(fixture.service.getChatsDirForArchiveState('active')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(
        lstat(fixture.service.getHarnessProjectDir()),
      ).rejects.toMatchObject({ code: 'ENOENT' });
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
      expect(fixture.fake.notifications[0]?.sessionId).toBe(
        fixture.parentSessionId,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when the restored snapshot registers a different worktree path than the persisted sidecar', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { divergentRegisteredWorktree: true },
    );
    try {
      expect(fixture.divergentWorktreePath).toBeDefined();
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(
          stderrLines.some((line) =>
            /has not restored its worktree directory.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when the registered worktree path diverges between notification acceptance retries', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        notificationAcks: [false, true],
        beforeNotificationAck: ({ execution }) => {
          execution.worktree = {
            slug: 'parent',
            path: execution.workspaceCwd,
            branch: 'main',
          };
        },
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
            /has not restored its worktree directory.*Completion was not delivered to the main workspace/i.test(
              line,
            ),
          ),
        ).toBe(true);
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('refuses delivery when persisted worktree paths match a retargeted symlink but checkedRoot changed', async () => {
    const fixtureRef: { current?: Fixture } = {};
    let realTwoPath = '';
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        notificationAcks: [false, true],
        beforeNotificationAck: async ({ execution }) => {
          const current = fixtureRef.current;
          if (!current) throw new Error('fixture not initialized');
          await unlink(current.worktreePath);
          await symlink(realTwoPath, current.worktreePath, 'dir');
          execution.worktree = {
            slug: 'parent',
            path: current.worktreePath,
            branch: 'worktree-parent',
          };
          execution.effectiveCwd = current.worktreePath;
        },
      },
    );
    fixtureRef.current = fixture;
    const realOne = path.join(
      fixture.workspaceCwd,
      '.qwen',
      'worktrees',
      'real-one',
    );
    const realTwo = path.join(
      fixture.workspaceCwd,
      '.qwen',
      'worktrees',
      'real-two',
    );
    await rename(fixture.worktreePath, realOne);
    await mkdir(realTwo, { recursive: true });
    await symlink(realOne, fixture.worktreePath, 'dir');
    realTwoPath = realTwo;
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(stderrLines.join('\n')).toMatch(
          /has not restored its worktree directory.*Completion was not delivered to the main workspace/i,
        );
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toContain(fixture.parentSessionId);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('detaches a restored parent with an active prompt even when it is not attached after readiness failure', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        reapedParentHasActivePrompt: true,
        reapedParentCurrentCwd: 'worktreePath',
        leaveEffectiveCwdOutsideWorktree: true,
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
        expect(stderrLines.join('\n')).toMatch(
          /has not restored its worktree directory.*Completion was not delivered to the main workspace/i,
        );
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

  it('detaches an attached restored parent without an active prompt after readiness failure', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        reapedParentAttached: true,
        reapedParentCurrentCwd: 'worktreePath',
        leaveEffectiveCwdOutsideWorktree: true,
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
        expect(stderrLines.join('\n')).toMatch(
          /has not restored its worktree directory.*Completion was not delivered to the main workspace/i,
        );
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

  it('refuses a restored parent with a foreign session identity and detaches its client', async () => {
    const foreignSessionId = randomUUID();
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { reapedParentResumedAs: foreignSessionId },
    );
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(stderrLines.join('\n')).toMatch(
          /restored under an unexpected identity.*it will be retried after the daemon restarts/i,
        );
      });
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.detaches).toContainEqual({
        sessionId: foreignSessionId,
        clientId: 'recovery-client',
      });
      expect(fixture.fake.kills).toEqual([]);
      await expectPendingRetained(fixture);
    } finally {
      await fixture.cleanup();
    }
  });

  it('delivers to the canonical lowercase session id restored for an uppercase caller spelling', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { reapedParentResumedAs: 'parentSessionId' },
    );
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId.toUpperCase(),
      });
      fixture.releaseChildTurn();

      await vi.waitFor(() => {
        expect(fixture.fake.notifications).toHaveLength(1);
      });
      expect(fixture.fake.notifications[0]?.sessionId).toBe(
        fixture.parentSessionId,
      );
      expect(fixture.fake.operations).toContain(
        `notify:${fixture.parentSessionId}`,
      );
    } finally {
      await fixture.cleanup();
    }
  });
});
