/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { formatAgentId } from '@qwen-code/qwen-code-core/agents/team/teamHelpers.js';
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
  expect(parseShellRoots([{ ...root, agentId: '代码审查' }])).toEqual([
    { ...root, agentId: '代码审查' },
  ]);
  expect(parseShellRoots([{ ...root, agentId: 'café' }])).toEqual([
    { ...root, agentId: 'café' },
  ]);
  expect(parseShellRoots([{ ...root, agentId: 'bad agent' }])).toBeUndefined();
  expect(parseShellRoots([{ ...root, agentId: 'evil\u202E' }])).toBeUndefined();
  expect(parseShellRoots([{ ...root, agentId: 'arena/a+b' }])).toEqual([
    { ...root, agentId: 'arena/a+b' },
  ]);
  expect(parseShellRoots([{ ...root, sessionId: '会话 1/α' }])).toEqual([
    { ...root, sessionId: '会话 1/α' },
  ]);
  const longSession = 's'.repeat(512);
  expect(parseShellRoots([{ ...root, sessionId: longSession }])).toEqual([
    { ...root, sessionId: longSession },
  ]);
  expect(
    parseShellRoots([{ ...root, sessionId: 's'.repeat(513) }]),
  ).toBeUndefined();
  expect(parseShellRoots([{ ...root, sessionId: 's\nx' }])).toBeUndefined();
  expect(parseShellRoots([{ ...root, sessionId: ' leading' }])).toBeUndefined();
  expect(
    parseShellRoots([{ ...root, sessionId: 'evil\u202E' }]),
  ).toBeUndefined();
  expect(
    parseShellRoots([{ ...root, sessionId: 'c1\u0085control' }]),
  ).toBeUndefined();
});

it('accepts bounded teammate IDs with one name and one team', () => {
  const teammate = { ...root, agentId: `qa-1@${'a'.repeat(155)}` };
  expect(parseShellRoots([teammate])).toEqual([teammate]);
  for (const agentId of [
    `${teammate.agentId}a`,
    '@demo',
    'alice@',
    'alice@@demo',
    'alice@demo.example',
    'alice@de\u202Emo',
  ]) {
    expect(parseShellRoots([{ ...root, agentId }])).toBeUndefined();
  }
});

it('accepts teammate IDs minted by core formatAgentId', () => {
  for (const [name, team] of [
    ['Alice', 'Demo'],
    ['QA_1', 'D3 Team'],
    ['d3-review', 'reviewers'],
    ['a'.repeat(79), 'b'.repeat(79)],
  ] as const) {
    const agentId = formatAgentId(name, team);
    expect(agentId.length).toBeLessThanOrEqual(160);
    expect(parseShellRoots([{ ...root, agentId }])).toEqual([
      { ...root, agentId },
    ]);
  }
});

it('omits unrecognized owners without hiding unrelated shell roots', () => {
  const main = { ...root, agentId: null };
  expect(parseShellRoots([])).toEqual([]);
  for (const agentId of [
    'general-purpose-call d3 weird!',
    `alice@${'a'.repeat(155)}`,
  ]) {
    const unknown = { ...root, pid: 333, agentId };
    expect(parseShellRoots([unknown])).toBeUndefined();
    expect(parseShellRoots([main, unknown])).toEqual([main]);
    expect(parseShellRoots([unknown, main])).toEqual([main]);
    expect(
      parseShellRoots([main, { ...unknown, pid: main.pid }]),
    ).toBeUndefined();
  }
});

it('keeps shell roots only for current sessions on a fresh shared legacy worker', async () => {
  const main = { ...root, agentId: null, callId: 'c1' };
  const teammate = {
    sessionId: 'other',
    agentId: 'alice@demo',
    pid: 555,
    callId: 'c2',
  };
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
        shellRoots: [
          main,
          teammate,
          { ...root, pid: 333, sessionId: 'private' },
        ],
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
      shellRoots: [main, teammate],
    },
  ]);
  sessions.set('s', {});
  expect(tracker.legacyWorkers()[0]).toMatchObject({
    sessionIds: ['other'],
    shellRoots: [teammate],
  });
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
  try {
    expect(tracker.legacyWorkers()).toEqual([]);
  } finally {
    clock.mockRestore();
  }
});
