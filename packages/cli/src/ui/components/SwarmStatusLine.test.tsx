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
import type {
  SwarmMemberRecord,
  SwarmSnapshotResponse,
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
  lastPostSeq: 2,
  lastReadSeq: 4,
  lastNudgedSeq: 4,
  createdAt: 1000,
  ...extra,
});

describe('SwarmStatusLine', () => {
  it('summarizes snapshots, renders status bar, and hides when empty', () => {
    expect(summarizeSwarmSnapshot(null)).toBeNull();
    expect(
      summarizeSwarmSnapshot({
        state: 'not_found',
        unchanged: false,
        swarm: null,
      }),
    ).toBeNull();
    expect(render(<SwarmStatusLineContent summary={null} />).lastFrame()).toBe(
      '',
    );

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
        mkMember('coordinator', { role: 'coordinator' }),
        mkMember('writer-1', { state: 'working', awaitingApproval: true }),
        mkMember('verifier', { role: 'verifier' }),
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

    const frame =
      render(
        <SwarmStatusLineContent summary={summary} maxWidth={120} />,
      ).lastFrame() ?? '';
    for (const part of [
      'Swarm: API Migration',
      '1/2 working',
      '4 posts',
      '1 awaiting approval',
      'Alt+S /swarm board',
    ]) {
      expect(frame).toContain(part);
    }

    const noApproval =
      render(
        <SwarmStatusLineContent
          summary={{ ...summary!, awaitingApprovalCount: 0 }}
          maxWidth={120}
        />,
      ).lastFrame() ?? '';
    expect(noApproval).toContain('#4 @verifier');
  });
});
