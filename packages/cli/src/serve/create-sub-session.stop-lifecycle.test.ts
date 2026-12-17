/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { SessionArchiveCoordinator } from './server/session-archive.js';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('@qwen-code/serve/support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));
vi.mock('./session-organization-helpers.js', () => ({
  createSessionOrganizationService: () => ({
    updateSessionOrganization: vi.fn().mockResolvedValue(undefined),
  }),
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

const WS_A = '/tmp/ws-a';
const WS_B = '/tmp/ws-b';

function createTwoWorkspaces(options?: {
  notificationAcks?: boolean[];
  blockTarget?: boolean;
}) {
  const archiveCoordinator = new SessionArchiveCoordinator();
  const a = makeFakeBridge({
    notificationAcks:
      options?.notificationAcks ?? Array.from({ length: 1000 }, () => false),
    approvalModes: { caller: 'default' },
  });
  const b = makeFakeBridge({
    defaultMode: 'yolo',
    ...(options?.blockTarget
      ? { events: () => [], blockAfterEvents: true }
      : { events: (promptId) => [chunk('from b'), turnComplete(promptId)] }),
  });
  const targetActive = true;
  const launcherB = createSubSessionLauncher({
    getBridge: () => b.bridge,
    getArchiveCoordinator: () => archiveCoordinator,
    isTrusted: () => targetActive,
    boundWorkspace: WS_B,
  });
  const assertTargetCurrent = () => {
    if (!targetActive) {
      throw new Error('The target runtime is no longer active');
    }
  };
  const launcherA = createSubSessionLauncher({
    getBridge: () => a.bridge,
    getArchiveCoordinator: () => archiveCoordinator,
    boundWorkspace: WS_A,
    isTrusted: () => true,
    resolveWorkspace: (selector) =>
      selector === WS_B
        ? {
            kind: 'found',
            launcher: launcherB,
            workspaceId: 'ws-b',
            workspaceCwd: WS_B,
            workspaceGeneration: 'generation-b',
            assertCurrent: assertTargetCurrent,
          }
        : {
            kind: 'refused',
            code: 'workspace_not_found',
            reason: `No registered workspace matches "${selector}".`,
          },
  });
  return { a, b, launcherA, launcherB };
}

describe('sub-session stop lifecycle', () => {
  it('aborts a completion delivery waiting on parent acceptance when the target stops', async () => {
    const { a, b, launcherA, launcherB } = createTwoWorkspaces();
    await launcherA.launch({
      prompt: 'p',
      completion: 'sent',
      workspace: WS_B,
      workspaceGeneration: 'generation-b',
      callerSessionId: 'caller',
    });
    await vi.waitFor(() => expect(a.operations).toContain('notify:caller'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 1000);
      timer.unref?.();
    });
    const stopped = await Promise.race([
      Promise.resolve(launcherB.stop('workspace_stopped')).then(
        () => 'stopped' as const,
      ),
      timeout,
    ]);
    clearTimeout(timer);
    expect(stopped).toBe('stopped');
    expect(a.notifications).toEqual([]);
    expect(b.notifications).toEqual([]);
    await launcherA.stop();
  });

  it('delivers one cancelled notification when the target stops before completion delivery', async () => {
    const { a, b, launcherA, launcherB } = createTwoWorkspaces({
      notificationAcks: [],
      blockTarget: true,
    });
    try {
      await launcherA.launch({
        prompt: 'p',
        completion: 'sent',
        workspace: WS_B,
        workspaceGeneration: 'generation-b',
        callerSessionId: 'caller',
      });
      await vi.waitFor(() => expect(b.subscriptions).toHaveLength(1));
      await launcherB.stop('workspace_stopped');
      await vi.waitFor(() => expect(a.notifications).toHaveLength(1), {
        timeout: 1000,
      });
      expect(a.notifications[0]?.notification).toMatchObject({
        status: 'cancelled',
      });
    } finally {
      await launcherA.stop();
      await launcherB.stop();
    }
  });

  it('stop waits for an in-flight follow-up restore and never dispatches it', async () => {
    let resumeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resumeStarted = resolve;
    });
    let releaseResume!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    const archiveCoordinator = new SessionArchiveCoordinator();
    const fake = makeFakeBridge({
      restoredCallerParents: { kid: 'caller' },
      beforeResumeSession: () => {
        resumeStarted();
        return gate;
      },
      approvalModes: { caller: 'default', kid: 'default' },
      resumable: ['kid'],
      events: (promptId) => [turnComplete(promptId)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: '/tmp/ws',
      getArchiveCoordinator: () => archiveCoordinator,
    });
    try {
      const launch = launcher.launch({
        prompt: 'and now?',
        completion: 'first-turn',
        sessionId: 'kid',
        callerSessionId: 'caller',
      });
      await started;
      let stopped = false;
      const stop = Promise.resolve(launcher.stop()).then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      releaseResume();
      await expect(launch).rejects.toThrow(/daemon is shutting down/);
      await stop;
      expect(fake.prompts).toEqual([]);
    } finally {
      releaseResume();
      await Promise.resolve(launcher.stop());
    }
  });
});
