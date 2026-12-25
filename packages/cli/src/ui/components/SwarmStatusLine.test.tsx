/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { render } from 'ink-testing-library';
import {
  SwarmStatusLineContent,
  summarizeSwarmSnapshot,
} from './SwarmStatusLine.js';
import type { SwarmSnapshotResponse } from '@qwen-code/qwen-code-core/agents/swarm/types.js';

describe('SwarmStatusLine', () => {
  it('returns null summary for not_found or unchanged snapshots', () => {
    expect(summarizeSwarmSnapshot(null)).toBeNull();
    expect(
      summarizeSwarmSnapshot({
        state: 'not_found',
        unchanged: false,
        swarm: null,
      }),
    ).toBeNull();
  });

  it('summarizes working members, post count, awaiting approval, and latest post', () => {
    const snapshot: SwarmSnapshotResponse = {
      state: 'live',
      unchanged: false,
      etag: 'e1',
      revision: 2,
      rosterKey: 'rk1',
      swarm: {
        swarmId: 'sw-1',
        sessionId: 'sess-1',
        title: 'API Migration',
        createdAt: 1000,
        updatedAt: 2000,
        head: 4,
        revision: 2,
        rosterKey: 'rk1',
      },
      members: [
        {
          name: 'coordinator',
          role: 'coordinator',
          addedBy: 'coordinator',
          agentId: 'c',
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          state: 'waiting',
          postsCount: 2,
          lastPostSeq: 2,
          lastReadSeq: 4,
          lastNudgedSeq: 4,
          createdAt: 1000,
        },
        {
          name: 'writer-1',
          role: 'worker',
          addedBy: 'coordinator',
          agentId: 'w1',
          workspaceMode: 'share',
          workspacePath: '/repo-wt1',
          state: 'working',
          awaitingApproval: true,
          postsCount: 1,
          lastPostSeq: 3,
          lastReadSeq: 3,
          lastNudgedSeq: 3,
          createdAt: 1001,
        },
        {
          name: 'verifier',
          role: 'verifier',
          addedBy: 'coordinator',
          agentId: 'v1',
          workspaceMode: 'inherit',
          workspacePath: '/repo',
          state: 'waiting',
          postsCount: 1,
          lastPostSeq: 4,
          lastReadSeq: 4,
          lastNudgedSeq: 4,
          createdAt: 1002,
        },
      ],
      plan: null,
      head: 4,
      posts: [
        {
          seq: 4,
          agent: 'verifier',
          text: '@coordinator all checks green',
          mentions: ['coordinator'],
          all: false,
          refs: [],
          ts: 2000,
        },
      ],
      incremental: false,
    };

    const summary = summarizeSwarmSnapshot(snapshot);
    expect(summary).toMatchObject({
      swarmId: 'sw-1',
      title: 'API Migration',
      head: 4,
      workingCount: 1,
      activeCount: 2,
      awaitingApprovalCount: 1,
    });

    const { lastFrame } = render(
      <SwarmStatusLineContent summary={summary} maxWidth={120} />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Swarm: API Migration');
    expect(frame).toContain('1/2 working');
    expect(frame).toContain('4 posts');
    expect(frame).toContain('1 awaiting approval');
    expect(frame).toContain('Alt+S /swarm board');

    const { lastFrame: noApprovalFrame } = render(
      <SwarmStatusLineContent
        summary={{ ...summary!, awaitingApprovalCount: 0 }}
        maxWidth={120}
      />,
    );
    expect(noApprovalFrame() ?? '').toContain('#4 @verifier');
  });

  it('renders nothing when summary is null', () => {
    const { lastFrame } = render(<SwarmStatusLineContent summary={null} />);
    expect(lastFrame()).toBe('');
  });
});
