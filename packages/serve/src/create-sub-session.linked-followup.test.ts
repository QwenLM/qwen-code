/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { makeFakeBridge } from './__tests__/create-sub-session-fakes.js';
import { createSubSessionLauncher } from './create-sub-session.js';
import * as linkClient from './daemon-link-client.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

describe('linked follow-up ownership', () => {
  const parent = 'daemon-link:grant-a:caller';
  const child = { sourceType: 'sub_session', parentSessionId: parent };
  const workspaceCwd = '/srv/workspace';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps a person’s send on the caller while using ordinary delegation on the target', async () => {
    const fake = makeFakeBridge({
      approvalModes: { caller: 'default' },
      restoredCallerParents: { caller: 'parent' },
    });
    const link = {
      name: 'devbox',
      url: 'https://devbox.example',
      secret: 'test',
      createdAt: '',
    };
    const binding = {
      workspaceId: 'b',
      workspaceGeneration: 'gen-b',
      workspaceCwd,
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: workspaceCwd,
      isTrusted: () => true,
      readDaemonLinks: () => [link],
    });
    const sessionId = randomUUID();
    const taskId = `${sessionId}:${randomUUID()}`;
    const info = {
      callerSessionId: 'caller',
      prompt: 'please <check>',
      daemon: link.name,
      workspace: 'b',
      sessionId,
    };
    const resolve = vi
      .spyOn(linkClient, 'resolveLinkedWorkspace')
      .mockResolvedValue(binding);
    const stream = vi
      .spyOn(linkClient, 'streamLinkedLaunch')
      .mockImplementation(async (_link, _request, emit) => {
        emit({ type: 'accepted', ...binding, sessionId, taskId });
        emit({ type: 'waiting', waitingForInput: true });
        expect(launcher.listOutgoing('caller')).toMatchObject([
          {
            id: taskId,
            daemonLink: link.name,
            ...binding,
            byPerson: true,
            waitingForInput: true,
          },
        ]);
        emit({
          type: 'completion',
          notification: {
            status: 'completed',
            modelText:
              '<task-notification><result>done</result></task-notification>',
          },
        });
        emit({ type: 'settled', status: 'completed' });
      });
    await expect(
      launcher.launch({
        ...info,
        completion: 'sent',
        workspaceGeneration: 'gen-b',
      }),
    ).rejects.toThrow('nesting');
    expect(resolve).not.toHaveBeenCalled();
    await expect(launcher.launchForPerson(info)).resolves.toEqual({
      ...binding,
      daemonLink: link.name,
      sessionId,
      taskId,
    });
    expect(resolve).toHaveBeenCalledOnce();
    expect(stream.mock.calls[0]?.[1]).toEqual({
      ...binding,
      prompt: info.prompt,
      callerSessionId: 'caller',
      callerWorkspaceCwd: workspaceCwd,
      completion: 'sent',
      sessionId,
      approvalMode: 'default',
    });
    expect(fake.externalRecords).toMatchObject([
      {
        request: {
          recordKey: `send:${taskId}`,
          modelText: expect.stringContaining('daemon="devbox"'),
          payload: { sentTo: { sessionId, title: 'devbox · please <check>' } },
        },
      },
    ]);
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    const { notification } = fake.notifications[0]!;
    expect(notification.taskId).toBe(taskId);
    expect(notification.displayText).toContain('qwen-remote-session://devbox/');
    expect(notification.modelText).toContain(
      '<message>please &lt;check&gt;</message>',
    );
    expect(notification.modelText).toContain('<result>done</result>');
    expect(notification).not.toHaveProperty('fromSession');
    expect(launcher.listOutgoing('caller')).toMatchObject([
      { status: 'completed', waitingForInput: false },
    ]);
    await expect(
      launcher.queryOutgoing(
        { callerSessionId: 'caller', taskIds: [taskId], timeoutMs: 0 },
        new AbortController().signal,
      ),
    ).resolves.toEqual({
      tasks: [
        {
          taskId,
          status: 'unavailable',
          unavailableReason: 'unknown',
        },
      ],
      timedOut: false,
    });
  });

  it('stop waits for an accepted linked sent stream to settle', async () => {
    const fake = makeFakeBridge({
      approvalModes: { caller: 'default' },
      restoredCallerParents: { caller: 'parent' },
    });
    const link = {
      name: 'devbox',
      url: 'https://devbox.example',
      secret: 'test',
      createdAt: '',
    };
    const binding = {
      workspaceId: 'b',
      workspaceGeneration: 'gen-b',
      workspaceCwd,
    };
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: workspaceCwd,
      isTrusted: () => true,
      readDaemonLinks: () => [link],
    });
    const sessionId = randomUUID();
    const taskId = sessionId;
    vi.spyOn(linkClient, 'resolveLinkedWorkspace').mockResolvedValue(binding);
    let releaseStream!: () => void;
    vi.spyOn(linkClient, 'streamLinkedLaunch').mockImplementation(
      async (_link, _request, emit) => {
        emit({ type: 'accepted', ...binding, sessionId, taskId });
        await new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
      },
    );
    await launcher.launchForPerson({
      callerSessionId: 'caller',
      prompt: 'linked work',
      daemon: link.name,
      workspace: 'b',
    });
    let stopped = false;
    const stop = Promise.resolve(launcher.stop()).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    releaseStream();
    await stop;
    expect(stopped).toBe(true);
    expect(launcher.listOutgoing('caller')).toMatchObject([
      { id: taskId, status: 'failed' },
    ]);
  });

  it.each(['refused', 'dispatched'] as const)(
    'keeps a linked first-turn follow-up queued and reports only actual writes (%s)',
    async (outcome) => {
      const sessionId = randomUUID();
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue('active');
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue(child);
      let release!: () => void;
      const queue = new Promise<void>((resolve) => (release = resolve));
      const beforeQueuedDispatch = vi.fn(() => queue);
      const fake = makeFakeBridge({
        resumable: [sessionId],
        defaultMode: 'default',
        beforeQueuedDispatch,
        blockAfterEvents: true,
      });
      vi.spyOn(fake.bridge, 'getSessionSummary').mockReturnValue({
        ...fake.bridge.getSessionSummary(sessionId),
        workspaceCwd,
        ...child,
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        getArchiveCoordinator: () => new SessionArchiveCoordinator(),
        boundWorkspace: workspaceCwd,
      });
      const started = vi.fn();
      const dispatched = vi.fn(() => fake.prompts.length);
      const result = launcher.launchForRemoteCaller(
        {
          sessionId,
          callerSessionId: parent,
          prompt: 'continue',
          completion: 'first-turn',
        },
        {
          approvalMode: ApprovalMode.DEFAULT,
          link: { capKey: 'daemon-link:grant-a' },
          assertCurrent() {},
          async deliverCompletion() {},
          report: {
            signal: new AbortController().signal,
            reserve: () => () => {},
            reserveFirstTurn: () => () => {},
            started,
            dispatched,
            waiting: vi.fn(),
            settled: vi.fn(),
          },
        },
      );
      try {
        await vi.waitFor(() =>
          expect(beforeQueuedDispatch).toHaveBeenCalledOnce(),
        );
        await vi.waitFor(() => expect(started).toHaveBeenCalledOnce());
        expect(dispatched).not.toHaveBeenCalled();
        if (outcome === 'refused') fake.changeApprovalMode(sessionId, 'yolo');
        release();
        if (outcome === 'refused') {
          await expect(result).rejects.toThrow('approval mode changed');
          expect(fake.prompts).toEqual([]);
          expect(dispatched).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
          expect(dispatched).toHaveReturnedWith(1);
        }
      } finally {
        release();
        await launcher.stop();
      }
    },
  );

  it.each([
    ['archived', 'archived', child, child],
    ['ambiguous', 'conflict', child, child],
    ['unreadable', 'active', undefined, child],
    ['local', 'active', { ...child, parentSessionId: 'caller' }, child],
    [
      'another grant',
      'active',
      { ...child, parentSessionId: 'daemon-link:grant-b:caller' },
      child,
    ],
    [
      'another caller',
      'active',
      { ...child, parentSessionId: 'daemon-link:grant-a:other' },
      child,
    ],
    ['wrong source', 'active', { ...child, sourceType: 'side_task' }, child],
    [
      'different live parent',
      'active',
      child,
      { ...child, parentSessionId: 'other' },
    ],
    [
      'different live workspace',
      'active',
      child,
      { ...child, workspaceCwd: '/srv/other' },
    ],
  ] as const)(
    'refuses %s before attaching or dispatching',
    async (_, state, stored, live) => {
      const sessionId = randomUUID();
      vi.spyOn(
        SessionService.prototype,
        'getSessionLocation',
      ).mockResolvedValue(state);
      vi.spyOn(
        SessionService.prototype,
        'readCreationMetadataIfReadable',
      ).mockResolvedValue(stored);
      const fake = makeFakeBridge({ resumable: [sessionId] });
      const summary = fake.bridge.getSessionSummary(sessionId);
      vi.spyOn(fake.bridge, 'getSessionSummary').mockReturnValue({
        ...summary,
        workspaceCwd,
        ...live,
      });
      const launcher = createSubSessionLauncher({
        getBridge: () => fake.bridge,
        getArchiveCoordinator: () => new SessionArchiveCoordinator(),
        boundWorkspace: workspaceCwd,
      });
      await expect(
        launcher.launchForRemoteCaller(
          {
            sessionId,
            callerSessionId: parent,
            prompt: 'continue',
            completion: 'sent',
          },
          {
            approvalMode: ApprovalMode.DEFAULT,
            link: { capKey: 'daemon-link:grant-a' },
            assertCurrent() {},
            async deliverCompletion() {},
          },
        ),
      ).rejects.toMatchObject({ code: 'session_not_found' });
      expect(fake.resumes).toEqual([]);
      expect(fake.prompts).toEqual([]);
      expect(fake.spawns).toEqual([]);
    },
  );
});
