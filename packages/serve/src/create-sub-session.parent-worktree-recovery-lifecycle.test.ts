/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';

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
import * as linkClient from './daemon-link-client.js';
import { createFileSubSessionTaskRegistry } from './sub-session-task-registry.js';

const chunkFor = (promptId: string, text: string): FakeEvent =>
  ({ ...chunk(text), promptId }) as FakeEvent;

describe('cold worktree parent recovery lifecycle', () => {
  beforeEach(() => {
    stderrLines.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('stops cold restore before resuming when the launcher stops while getWorktreeRoot is pending', async () => {
    let rootEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      rootEntered = resolve;
    });
    let releaseRoot!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseRoot = resolve;
    });
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        getWorktreeRoot: async () => {
          rootEntered();
          await rootGate;
          return '.qwen/worktrees';
        },
      },
    );
    const chatsDirSpy = vi.spyOn(
      SessionService.prototype,
      'getChatsDirForArchiveState',
    );
    const harnessDirSpy = vi.spyOn(
      SessionService.prototype,
      'getHarnessProjectDir',
    );
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();
      await entered;

      const stopped = fixture.launcher.stop();
      releaseRoot();
      await stopped;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fixture.resumeSpy).not.toHaveBeenCalled();
      expect(fixture.fake.relocations).toEqual([]);
      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toEqual([]);
      expect(chatsDirSpy).not.toHaveBeenCalled();
      expect(harnessDirSpy).not.toHaveBeenCalled();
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

  it('cleans up a restored parent once and skips readiness checks when stop happens during restore', async () => {
    let restoreEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      restoreEntered = resolve;
    });
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    const fixtureRef: {
      current?: Awaited<ReturnType<typeof createParentWorktreeFixture>>;
    } = {};
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        restoreColdWorktreeSession: async (input) => {
          restoreEntered();
          await restoreGate;
          return fixtureRef.current!.restorer(input);
        },
      },
    );
    fixtureRef.current = fixture;
    const snapshotSpy = vi.spyOn(
      fixture.fake.bridge,
      'getSessionExecutionSnapshot',
    );
    try {
      await fixture.launcher.launch({
        prompt: 'background work',
        completion: 'sent',
        callerSessionId: fixture.parentSessionId,
      });
      fixture.releaseChildTurn();
      await entered;
      snapshotSpy.mockClear();

      const stopped = fixture.launcher.stop();
      releaseRestore();
      await stopped;
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(fixture.fake.notifications).toEqual([]);
      expect(fixture.fake.kills).toEqual([fixture.parentSessionId]);
      expect(snapshotSpy).not.toHaveBeenCalled();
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

  it('aborts cross-workspace cold restore when the caller loses trust before restore starts', async () => {
    let rootEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      rootEntered = resolve;
    });
    let releaseRoot!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseRoot = resolve;
    });
    let trusted = true;
    const fixtureA = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { isTrusted: () => trusted },
    );
    const chatsDirSpy = vi.spyOn(
      SessionService.prototype,
      'getChatsDirForArchiveState',
    );
    const harnessDirSpy = vi.spyOn(
      SessionService.prototype,
      'getHarnessProjectDir',
    );
    try {
      await fixtureA.launcher.stop();
      const fakeB = makeFakeBridge({
        defaultMode: 'default',
        events: (pid) => [chunkFor(pid, 'remote done'), turnComplete(pid)],
      });
      const launcherB = createSubSessionLauncher({
        getBridge: () => fakeB.bridge,
        boundWorkspace: '/srv/workspace-b',
        isTrusted: () => true,
      });
      const launcherA = createSubSessionLauncher({
        getBridge: () => fixtureA.fake.bridge,
        getArchiveCoordinator: () => fixtureA.archiveCoordinator,
        boundWorkspace: fixtureA.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixtureA.runtimeBaseDir,
        isTrusted: () => trusted,
        restoreColdWorktreeSession: fixtureA.restorer,
        getWorktreeRoot: async () => {
          rootEntered();
          await rootGate;
          return '.qwen/worktrees';
        },
        resolveWorkspace: () => ({
          kind: 'found',
          launcher: launcherB,
          workspaceId: 'ws-b',
          workspaceCwd: '/srv/workspace-b',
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
          workspace: '/srv/workspace-b',
          workspaceGeneration: 'gen-b',
        });
        await entered;
        chatsDirSpy.mockClear();
        harnessDirSpy.mockClear();
        trusted = false;
        releaseRoot();
        await vi.waitFor(() => {
          expect(stderrLines.join('\n')).toMatch(
            /This workspace is not trusted or is no longer active/i,
          );
        });
        expect(fixtureA.resumeSpy).not.toHaveBeenCalled();
        expect(fixtureA.fake.relocations).toEqual([]);
        expect(fixtureA.fake.notifications).toEqual([]);
        expect(chatsDirSpy).not.toHaveBeenCalled();
        expect(harnessDirSpy).not.toHaveBeenCalled();
      } finally {
        await launcherA.stop();
        await launcherB.stop();
      }
    } finally {
      await fixtureA.cleanup();
    }
  });

  it('aborts cross-workspace cold restore when the caller loses trust while restore is in flight', async () => {
    let restoreEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      restoreEntered = resolve;
    });
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let trusted = true;
    let restoreWasEntered = false;
    const fixtureA = await createParentWorktreeFixture(
      createSubSessionLauncher,
      { isTrusted: () => trusted },
    );
    try {
      await fixtureA.launcher.stop();
      const fakeB = makeFakeBridge({
        defaultMode: 'default',
        events: (pid) => [chunkFor(pid, 'remote done'), turnComplete(pid)],
      });
      const launcherB = createSubSessionLauncher({
        getBridge: () => fakeB.bridge,
        boundWorkspace: '/srv/workspace-b',
        isTrusted: () => true,
      });
      const launcherA = createSubSessionLauncher({
        getBridge: () => fixtureA.fake.bridge,
        getArchiveCoordinator: () => fixtureA.archiveCoordinator,
        boundWorkspace: fixtureA.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixtureA.runtimeBaseDir,
        isTrusted: () => trusted,
        restoreColdWorktreeSession: async (input) => {
          restoreWasEntered = true;
          restoreEntered();
          await restoreGate;
          return fixtureA.restorer(input);
        },
        resolveWorkspace: () => ({
          kind: 'found',
          launcher: launcherB,
          workspaceId: 'ws-b',
          workspaceCwd: '/srv/workspace-b',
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
          workspace: '/srv/workspace-b',
          workspaceGeneration: 'gen-b',
        });
        await entered;
        trusted = false;
        releaseRestore();
        await vi.waitFor(() => {
          expect(stderrLines.join('\n')).toMatch(
            /This workspace is not trusted or is no longer active/i,
          );
        });
        expect(restoreWasEntered).toBe(true);
        expect(fixtureA.resumeSpy).toHaveBeenCalled();
        expect(fixtureA.fake.notifications).toEqual([]);
        expect(fixtureA.fake.kills).toContain(fixtureA.parentSessionId);
      } finally {
        await launcherA.stop();
        await launcherB.stop();
      }
    } finally {
      await fixtureA.cleanup();
    }
  });

  it('restores a cold worktree parent into its worktree for a linked-daemon sent completion', async () => {
    const fixtureRef: {
      current?: Awaited<ReturnType<typeof createParentWorktreeFixture>>;
    } = {};
    let pendingAtAck = -1;
    const fixture = await createParentWorktreeFixture(
      createSubSessionLauncher,
      {
        beforeNotificationAck: () => {
          const current = fixtureRef.current;
          if (!current) throw new Error('fixture not initialized');
          const registry = createFileSubSessionTaskRegistry({
            runtimeBaseDir: current.runtimeBaseDir,
            workspaceCwd: current.workspaceCwd,
            workspaceId: 'ws-parent-wt',
          });
          pendingAtAck = registry.loadParent(current.parentSessionId)
            .pendingNotifications.length;
        },
      },
    );
    fixtureRef.current = fixture;
    let launcher: ReturnType<typeof createSubSessionLauncher> | undefined;
    try {
      await fixture.launcher.stop();
      const link = {
        name: 'devbox',
        url: 'https://devbox.example',
        secret: 'good-secret',
        createdAt: '',
      };
      const binding = {
        workspaceId: 'ws-b',
        workspaceGeneration: 'gen-b',
        workspaceCwd: '/srv/workspace-b',
      };
      vi.spyOn(linkClient, 'resolveLinkedWorkspace').mockResolvedValue(binding);
      const stream = vi
        .spyOn(linkClient, 'streamLinkedLaunch')
        .mockImplementation(async (_link, _request, emit) => {
          emit({
            type: 'accepted',
            ...binding,
            sessionId: 'child-linked',
            taskId: 'child-linked:task-1',
          });
          emit({
            type: 'completion',
            notification: {
              status: 'completed',
              modelText:
                '<task-notification><result>linked done</result></task-notification>',
            },
          });
          emit({ type: 'settled', status: 'completed' });
        });
      launcher = createSubSessionLauncher({
        getBridge: () => fixture.fake.bridge,
        getArchiveCoordinator: () => fixture.archiveCoordinator,
        boundWorkspace: fixture.workspaceCwd,
        workspaceId: 'ws-parent-wt',
        runtimeBaseDir: fixture.runtimeBaseDir,
        notifySentCompletion: true,
        isTrusted: () => true,
        restoreColdWorktreeSession: fixture.restorer,
        readDaemonLinks: () => [link],
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await launcher.launch({
        prompt: 'linked work',
        completion: 'sent',
        workspace: binding.workspaceCwd,
        workspaceGeneration: binding.workspaceGeneration,
        daemon: link.name,
        callerSessionId: fixture.parentSessionId,
      });
      await vi.waitFor(() => {
        expect(fixture.fake.notifications).toHaveLength(1);
      });
      expect(stream).toHaveBeenCalled();
      expect(fixture.resumeSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          suppressWorktreeContextRestore: true,
        }),
      );
      expect(fixture.fake.relocations).toEqual([
        expect.objectContaining({
          sessionId: fixture.parentSessionId,
          path: realpathSync(fixture.worktreePath),
        }),
      ]);
      expect(fixture.fake.notifications[0]?.sessionId).toBe(
        fixture.parentSessionId,
      );
      expect(pendingAtAck).toBe(1);
      await vi.waitFor(() => {
        const registry = createFileSubSessionTaskRegistry({
          runtimeBaseDir: fixture.runtimeBaseDir,
          workspaceCwd: fixture.workspaceCwd,
          workspaceId: 'ws-parent-wt',
        });
        expect(
          registry.loadParent(fixture.parentSessionId).pendingNotifications,
        ).toEqual([]);
      });
    } finally {
      await launcher?.stop();
      await fixture.cleanup();
    }
  });
});
