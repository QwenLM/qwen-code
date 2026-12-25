/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';

vi.mock('@qwen-code/qwen-code-core/agents/swarm/swarm-store.js', () => ({
  readSwarmSnapshot: vi.fn(async () => ({
    state: 'not_found',
    unchanged: false,
    swarm: null,
  })),
}));

vi.mock('../hooks/useKeypress.js', () => ({
  useKeypress: vi.fn(),
}));

import {
  SwarmBoardView,
  filterBoardPosts,
  parseTranscriptLines,
  sortRosterMembers,
  type SwarmBoardData,
} from './SwarmBoardView.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  SwarmBoardMessage,
  SwarmMemberRecord,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';

const sampleMembers: SwarmMemberRecord[] = [
  {
    name: 'retired-worker',
    role: 'worker',
    addedBy: 'coordinator',
    agentId: 'r1',
    workspaceMode: 'inherit',
    workspacePath: '/repo',
    state: 'killed',
    postsCount: 1,
    lastPostSeq: 1,
    lastReadSeq: 1,
    lastNudgedSeq: 1,
    createdAt: 1000,
  },
  {
    name: 'worker-a',
    role: 'worker',
    addedBy: 'coordinator',
    agentId: 'w1',
    workspaceMode: 'share',
    workspacePath: '/repo-wt',
    state: 'working',
    awaitingApproval: true,
    postsCount: 2,
    lastPostSeq: 2,
    lastReadSeq: 2,
    lastNudgedSeq: 2,
    createdAt: 1001,
  },
  {
    name: 'coordinator',
    role: 'coordinator',
    addedBy: 'coordinator',
    agentId: 'c',
    workspaceMode: 'inherit',
    workspacePath: '/repo',
    state: 'waiting',
    postsCount: 1,
    lastPostSeq: 1,
    lastReadSeq: 2,
    lastNudgedSeq: 2,
    createdAt: 999,
  },
];

const samplePosts: SwarmBoardMessage[] = [
  {
    seq: 1,
    agent: 'coordinator',
    text: '@worker-a own auth.ts',
    mentions: ['worker-a'],
    all: false,
    refs: [],
    ts: 1700000000000,
  },
  {
    seq: 2,
    agent: 'worker-a',
    text: '@verifier ready for review on #1',
    mentions: ['verifier'],
    all: false,
    refs: [1],
    ts: 1700000005000,
  },
];

describe('SwarmBoardView helpers and rendering', () => {
  it('sorts coordinator first, then awaitingApproval / working, then retired last', () => {
    const sorted = sortRosterMembers(sampleMembers);
    expect(sorted.map((m) => m.name)).toEqual([
      'coordinator',
      'worker-a',
      'retired-worker',
    ]);
  });

  it('filters board posts by member and search query', () => {
    expect(
      filterBoardPosts(samplePosts, { memberFilter: 'verifier' }).map(
        (p) => p.seq,
      ),
    ).toEqual([2]);
    expect(
      filterBoardPosts(samplePosts, { query: 'auth.ts' }).map((p) => p.seq),
    ).toEqual([1]);
  });

  it('parses ChatRecord and plain JSONL transcript lines and ignores truncated trailing lines', () => {
    const isoTs = '2026-12-25T15:30:00.000Z';
    const raw = [
      JSON.stringify({
        uuid: 'u1',
        type: 'user',
        timestamp: isoTs,
        message: { role: 'user', parts: [{ text: 'Check auth.ts' }] },
      }),
      JSON.stringify({
        uuid: 'u2',
        type: 'assistant',
        timestamp: '2026-12-25T15:30:05.000Z',
        message: {
          role: 'model',
          parts: [
            { text: 'Found race condition' },
            { functionCall: { name: 'edit', args: { file: 'auth.ts' } } },
          ],
        },
      }),
      JSON.stringify({
        uuid: 'u3',
        type: 'tool_result',
        timestamp: '2026-12-25T15:30:06.000Z',
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'edit',
                response: { output: 'Applied edit' },
              },
            },
          ],
        },
      }),
      JSON.stringify({ role: 'model', text: 'Legacy plain text', ts: 2000 }),
      '{"role":"model","text":"truncated',
    ].join('\n');

    const entries = parseTranscriptLines(raw);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toEqual({
      role: 'user',
      text: 'Check auth.ts',
      ts: Date.parse(isoTs),
    });
    expect(entries[1]).toMatchObject({
      role: 'assistant',
      text: 'Found race condition\n[tool_call: edit]',
    });
    expect(entries[2]).toMatchObject({
      role: 'tool_result',
      text: '[tool_result: edit] Applied edit',
    });
    expect(entries[3]).toEqual({
      role: 'model',
      text: 'Legacy plain text',
      ts: 2000,
    });
  });

  it('renders 3-pane Roster, Posts, and Message TUI layout', () => {
    const initialData: SwarmBoardData = {
      swarmId: 'sw-1',
      title: 'Auth Fix',
      head: 2,
      members: sampleMembers,
      posts: samplePosts,
    };
    const fakeConfig = {
      getSessionId: () => 'sess-1',
      getSwarmManager: () => null,
    } as unknown as Config;

    const { lastFrame } = render(
      <SwarmBoardView
        config={fakeConfig}
        width={100}
        height={24}
        onClose={vi.fn()}
        initialData={initialData}
      />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Swarm Board: Auth Fix');
    expect(frame).toContain('Roster (3)');
    expect(frame).toContain('coordinator');
    expect(frame).toContain('worker-a');
    expect(frame).toContain('Posts (2/2)');
    expect(frame).toContain('#1 @coordinator');
    expect(frame).toContain('#2 @worker-a');
    expect(frame).toContain('Public board post');
  });
});
