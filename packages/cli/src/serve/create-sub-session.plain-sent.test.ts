/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  chunk,
  makeFakeBridge,
  turnComplete,
} from './__tests__/create-sub-session-fakes.js';

vi.mock('../utils/stdioHelpers.js', () => ({
  writeStderrLine: () => {},
}));

const { createSubSessionLauncher, MAX_OUTGOING_PER_CALLER } = await import(
  './create-sub-session.js'
);

describe('plain sent sub-session launches', () => {
  const WS = '/tmp/ws';

  it('lists a plain sent launch until its turn settles without reporting back', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    const res = await launcher.launch({
      prompt: 'research it',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')).toEqual([
        expect.objectContaining({
          id: res.sessionId,
          sessionId: res.sessionId,
          workspaceCwd: WS,
          label: 'research it',
          byPerson: false,
          status: 'completed',
        }),
      ]),
    );
    expect(fake.workspaceEvents).toEqual([
      { type: 'sub_session_task_changed', data: { sessionId: 'parent-1' } },
      { type: 'sub_session_task_changed', data: { sessionId: 'parent-1' } },
    ]);
    expect(fake.notifications).toEqual([]);
    launcher.stop();
  });

  it('shows a plain sent launch waiting on a person', async () => {
    const fake = makeFakeBridge({
      events: () => [
        { v: 1, type: 'permission_request', data: { requestId: 'p1' } },
      ],
      blockAfterEvents: true,
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    await launcher.launch({
      prompt: 'research it',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'running',
        waitingForInput: true,
      }),
    );
    launcher.stop();
    await vi.waitFor(() =>
      expect(launcher.listOutgoing('parent-1')[0]).toMatchObject({
        status: 'cancelled',
        waitingForInput: false,
      }),
    );
    expect(fake.notifications).toEqual([]);
  });

  it('does not list a scheduled-task run', async () => {
    const fake = makeFakeBridge({
      events: (pid) => [chunk('done'), turnComplete(pid)],
    });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
    });
    await launcher.launch({
      prompt: 'run the task',
      completion: 'sent',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:task-1',
      callerSessionId: 'parent-1',
    });
    expect(launcher.listOutgoing('parent-1')).toEqual([]);
    expect(fake.workspaceEvents).toEqual([]);
    launcher.stop();
  });

  it('counts plain sent records with first-turn ones and runs past their cap unlisted', async () => {
    const fake = makeFakeBridge({ blockAfterEvents: true });
    const launcher = createSubSessionLauncher({
      getBridge: () => fake.bridge,
      boundWorkspace: WS,
      firstTurnTimeoutMs: 10,
      maxConcurrentPerCaller: MAX_OUTGOING_PER_CALLER + 2,
      maxConcurrentTotal: MAX_OUTGOING_PER_CALLER + 2,
    });
    await Promise.all(
      Array.from({ length: MAX_OUTGOING_PER_CALLER }, (_, i) =>
        launcher.launch({
          prompt: `work ${i}`,
          completion: 'first-turn',
          callerSessionId: 'parent-1',
        }),
      ),
    );
    const plain = await launcher.launch({
      prompt: 'plain',
      completion: 'sent',
      callerSessionId: 'parent-1',
    });
    expect(launcher.listOutgoing('parent-1')).toHaveLength(
      MAX_OUTGOING_PER_CALLER,
    );
    expect(
      launcher.listOutgoing('parent-1').some((t) => t.id === plain.sessionId),
    ).toBe(false);
    const sent = await launcher.launchForPerson({
      callerSessionId: 'parent-1',
      prompt: 'one more',
    });
    expect(launcher.listOutgoing('parent-1').at(-1)).toMatchObject({
      id: sent.sessionId,
      status: 'running',
    });
    expect(fake.spawns).toHaveLength(MAX_OUTGOING_PER_CALLER + 2);
    launcher.stop();
  });
});
