/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdir, lstat, readFile, rm } from 'node:fs/promises';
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
      restarted = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        restoreColdWorktreeSession: fixture.restorer,
        isRecoveryReady: () => ready,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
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
    } finally {
      await fixture.cleanup();
    }
  });

  it('detaches an attached active restored parent when readiness verification fails instead of killing it', async () => {
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        reapedParentAttached: true,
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
        expect(
          stderrLines.some((line) =>
            /has not restored its worktree directory.*Completion was not delivered to the main workspace/i.test(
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
