/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
  turnError,
} from './__tests__/create-sub-session-fakes.js';
import { SessionArchiveCoordinator } from './server/session-archive.js';

vi.mock('./support/utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher } = await import('./create-sub-session.js');

describe('a new sub-session in the same workspace with notifyOnCompletion', () => {
  const WS = '/tmp/ws';
  const request = {
    prompt: 'research it',
    completion: 'sent',
    callerSessionId: 'parent-1',
    notifyOnCompletion: true,
  } as const;

  function setUp(options: Parameters<typeof makeFakeBridge>[0]) {
    const fake = makeFakeBridge(options);
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      getArchiveCoordinator: () => new SessionArchiveCoordinator(),
      boundWorkspace: WS,
    });
    return { fake, launcher };
  }

  it.each([
    [
      'completed',
      (pid: string) => [chunk('the answer'), turnComplete(pid)],
      'the answer',
    ],
    ['failed', (pid: string) => [turnError(pid, 'no quota')], 'no quota'],
    [
      'cancelled',
      (pid: string) => [chunk('half'), turnComplete(pid, 'cancelled')],
      'half',
    ],
  ])('tells the caller once when it has %s', async (status, events, text) => {
    const { fake, launcher } = setUp({ events });
    const { sessionId, taskId } = await launcher.launch(request);
    expect(taskId).toBeUndefined();

    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    await launcher.stop();
    expect(fake.notifications).toEqual([
      {
        sessionId: 'parent-1',
        notification: expect.objectContaining({
          taskId: sessionId,
          status,
          label: 'research it',
          modelText: expect.stringContaining(text),
        }),
      },
    ]);
    expect(launcher.listOutgoing('parent-1')).toEqual([
      expect.objectContaining({ id: sessionId, status, byPerson: false }),
    ]);
  });

  it('gives each of several sub-sessions a notice of its own', async () => {
    const { fake, launcher } = setUp({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const first = await launcher.launch(request);
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    const second = await launcher.launch(request);
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(2));
    expect(fake.notifications.map((n) => n.notification.taskId)).toEqual([
      first.sessionId,
      second.sessionId,
    ]);
    await launcher.stop();
  });

  it('refuses a caller that does not record its chat before it opens a session', async () => {
    const { fake, launcher } = setUp({
      canAcceptBackgroundNotifications: false,
    });
    await expect(launcher.launch(request)).rejects.toThrow(
      /needs chat recording in the caller/,
    );
    expect(fake.spawns).toEqual([]);

    const { notifyOnCompletion: _, ...plain } = request;
    await expect(launcher.launch(plain)).resolves.toMatchObject({
      sessionId: 'sub-1',
    });
    await launcher.stop();
  });

  it('restores a closed caller to tell it', async () => {
    const { fake, launcher } = setUp({
      events: (pid) => [chunk('done'), turnComplete(pid)],
      reapedParentSessionId: 'parent-1',
    });
    const { sessionId } = await launcher.launch(request);
    await vi.waitFor(() =>
      expect(fake.parentObserverClosures).toEqual([sessionId]),
    );
    expect(fake.resumes).toEqual([{ sessionId: 'parent-1', workspaceCwd: WS }]);
    expect(fake.notifications).toHaveLength(1);
    await launcher.stop();
  });

  it('adds no second notice to a follow-up', async () => {
    const { fake, launcher } = setUp({
      events: (pid) => [chunk('done'), turnComplete(pid)],
      defaultMode: 'yolo',
      resumable: ['sub-old'],
      restoredCallerParents: { 'sub-old': 'parent-1' },
    });
    const { taskId } = await launcher.launch({
      ...request,
      sessionId: 'sub-old',
    });
    await vi.waitFor(() => expect(fake.notifications).toHaveLength(1));
    await launcher.stop();
    expect(fake.notifications.map((n) => n.notification.taskId)).toEqual([
      taskId,
    ]);
  });
});
