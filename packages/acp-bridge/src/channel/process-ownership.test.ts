/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import type { HarnessChannel } from './channel-lifecycle.js';
import { createChannelResourceTracker } from './channel-resource-snapshot.js';
import { parseShellRoots } from './process-ownership.js';

const root = { sessionId: 's', agentId: 'a', pid: 222 };
it('projects only bounded identifiers and known measurements', () => {
  expect(
    parseShellRoots([
      {
        ...root,
        command: 'secret',
        env: {},
        callId: 'raw value',
        rssBytes: -1,
      },
    ]),
  ).toEqual([root]);
  expect(parseShellRoots([{ ...root, pid: -9 }])).toBeUndefined();
  expect(parseShellRoots(Array(33).fill(root))).toBeUndefined();
  expect(parseShellRoots([{ ...root, agentId: undefined }])).toBeUndefined();
});

it('keeps shared worker RSS separate, fences replacement, managed channels and expiry', async () => {
  const sessions = new Map([
    ['s', {}],
    ['other', {}],
  ]);
  const info = {
    id: 'channel',
    harness: { channel: { pid: 111 } } as HarnessChannel,
    connection: {
      extMethod: async () => ({
        rssBytes: 101,
        shellRoots: [root, { ...root, pid: 333, sessionId: 'private' }],
      }),
    },
  };
  const managed = {
    ...info,
    harness: {
      channel: { pid: 444 },
      executionEngine: 'managed',
    } as HarnessChannel,
  };
  const tracker = createChannelResourceTracker({
    sessions: () => sessions,
    boundWorkspace: '/mock',
    initTimeoutMs: 1000,
    liveChannelInfos: () => [info, managed],
    primaryChannel: () => undefined,
    getChannelClosedReject: () => new Promise<never>(() => {}),
    withWorkspaceStatusRead: (_, fn) => fn(),
    onDebugLine: vi.fn(),
  });
  await tracker.refreshChildResource();
  expect(tracker.legacyWorkers()).toEqual([
    {
      pid: 111,
      sampledAt: expect.any(Number),
      rssBytes: 101,
      sessionIds: ['s', 'other'],
      shellRoots: [root],
    },
  ]);
  sessions.set('s', {});
  expect(tracker.legacyWorkers()[0]).toMatchObject({
    sessionIds: ['other'],
    shellRoots: [],
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
  try {
    expect(tracker.legacyWorkers()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
