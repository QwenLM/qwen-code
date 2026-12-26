/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { render } from 'ink-testing-library';
import stringWidth from 'string-width';

vi.mock('@qwen-code/qwen-code-core/agents/swarm/swarm-store.js', () => ({
  readSwarmSnapshot: vi.fn(async () => ({
    state: 'not_found',
    unchanged: false,
    swarm: null,
  })),
}));
vi.mock('../hooks/useKeypress.js', () => ({ useKeypress: vi.fn() }));

import {
  SwarmBoardView,
  filterBoardPosts,
  parseTranscriptLines,
  sortRosterMembers,
} from './SwarmBoardView.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  SwarmBoardMessage,
  SwarmMemberRecord,
} from '@qwen-code/qwen-code-core/agents/swarm/types.js';

const mkMember = (
  name: string,
  extra: Partial<SwarmMemberRecord> = {},
): SwarmMemberRecord => ({
  name,
  role: 'worker',
  addedBy: 'coordinator',
  agentId: name,
  workspaceMode: 'inherit',
  workspacePath: '/repo',
  state: 'waiting',
  postsCount: 1,
  lastPostSeq: 1,
  lastReadSeq: 1,
  lastNudgedSeq: 1,
  createdAt: 1000,
  ...extra,
});

const sampleMembers: SwarmMemberRecord[] = [
  mkMember('retired-worker', { state: 'killed' }),
  mkMember('worker-a', {
    workspaceMode: 'share',
    workspacePath: '/repo-wt',
    state: 'working',
    awaitingApproval: true,
    postsCount: 2,
    lastPostSeq: 2,
    lastReadSeq: 2,
    lastNudgedSeq: 2,
  }),
  mkMember('coordinator', {
    role: 'coordinator',
    lastReadSeq: 2,
    lastNudgedSeq: 2,
  }),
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
  it('sorts roster, filters posts, and parses ChatRecord + plain JSONL transcripts', () => {
    expect(sortRosterMembers(sampleMembers).map((m) => m.name)).toEqual([
      'coordinator',
      'worker-a',
      'retired-worker',
    ]);
    expect(
      sortRosterMembers([
        mkMember('worker-alpha', { state: 'waiting' }),
        mkMember('worker-zulu', {
          state: 'waiting',
          awaitingApproval: true,
        }),
      ]).map((m) => m.name),
    ).toEqual(['worker-zulu', 'worker-alpha']);
    expect(
      filterBoardPosts(samplePosts, { memberFilter: 'verifier' }).map(
        (p) => p.seq,
      ),
    ).toEqual([2]);
    expect(
      filterBoardPosts(samplePosts, { query: 'auth.ts' }).map((p) => p.seq),
    ).toEqual([1]);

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
        initialData={{
          swarmId: 'sw-1',
          title: 'Auth Fix',
          head: 2,
          members: sampleMembers,
          posts: samplePosts,
        }}
      />,
    );
    const frame = lastFrame() ?? '';
    for (const text of [
      'Swarm Board: Auth Fix',
      'Roster (3)',
      'coordinator',
      'worker-a',
      'Posts (2/2)',
      '#1 @coordinator',
      '#2 @worker-a',
      'Public board post',
    ]) {
      expect(frame).toContain(text);
    }

    // Verify 80/100/120 column widths never overflow and keep a gap before the state token.
    const longName = 'member-name-24-chars-xyz';
    for (const cols of [80, 100, 120]) {
      const f =
        render(
          <SwarmBoardView
            config={fakeConfig}
            width={cols}
            height={24}
            onClose={vi.fn()}
            initialData={{
              swarmId: 'sw-1',
              title: 'Auth Fix',
              head: 2,
              members: [
                mkMember('coordinator', { role: 'coordinator' }),
                mkMember(longName, { state: 'working', postsCount: 2 }),
              ],
              posts: samplePosts,
            }}
          />,
        ).lastFrame() ?? '';
      for (const line of f.split('\n')) {
        expect(
          stringWidth(line),
          `cols=${cols} line=${JSON.stringify(line)}`,
        ).toBeLessThanOrEqual(cols);
      }
      expect(f).toMatch(/\sworking \(2\)/);
      if (cols === 120) {
        expect(f).toContain(longName);
      }
    }
  });

  it('keeps a roster name and its state badge separated at every width', () => {
    const fakeConfig = {
      getSessionId: () => 'sess-1',
      getSwarmManager: () => null,
    } as unknown as Config;
    const members = [
      mkMember('coordinator', { role: 'coordinator' }),
      mkMember('parser-regression-verify', {
        state: 'working',
        awaitingApproval: true,
        postsCount: 12,
      }),
    ];

    for (const width of [80, 100, 120]) {
      const { lastFrame, unmount } = render(
        <SwarmBoardView
          config={fakeConfig}
          width={width}
          height={24}
          onClose={vi.fn()}
          initialData={{
            swarmId: 'sw-1',
            title: 'Auth Fix',
            head: 2,
            members,
            posts: samplePosts,
          }}
        />,
      );
      const frame = lastFrame() ?? '';
      unmount();

      expect(frame).not.toMatch(
        /[a-z…](approval|waiting|working|stopped|retired)/,
      );
      expect(frame).toMatch(/\s(approval|waiting)\b/);
    }
  });
});
