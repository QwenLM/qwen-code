/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { deriveSidebarStacks } from './session-stack-map';

function member(
  id: string,
  number: number,
  base: string,
): DaemonSessionSummary {
  return {
    sessionId: id,
    workspaceCwd: '/tmp/project',
    updatedAt: '2026-01-01T00:00:00.000Z',
    prs: [
      {
        number,
        url: `https://github.com/o/r/pull/${number}`,
        state: 'open',
        headRefName: `feat/${id}`,
        baseRefName: base,
      },
    ],
  } as unknown as DaemonSessionSummary;
}

describe('deriveSidebarStacks', () => {
  it('dedupes a member present in both the active page and the pinned page', () => {
    const sessions = [
      member('a', 101, 'main'),
      member('b', 102, 'feat/a'),
      member('c', 103, 'feat/b'),
    ];
    const { stackSessions, stacksByIdentity } = deriveSidebarStacks(
      sessions,
      [sessions[1]!],
      (session) => session.sessionId,
    );
    expect(stackSessions).toHaveLength(3);
    expect(stacksByIdentity.get('b')).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
      stackChain: ['a', 'b', 'c'],
    });
  });

  it('still counts a reused ID when checking for duplicate PR owners', () => {
    const upstream = { number: 3, url: 'https://github.com/o/r/pull/3' };
    const a = member('a', 3, 'main');
    a.prs = [{ ...upstream, source: 'create' }];
    const child = member('child', 2, 'main');
    child.prs = [
      { ...child.prs![0]!, source: 'create', dependsOnPrs: [upstream] },
    ];
    const { stacksByIdentity } = deriveSidebarStacks(
      [a, { ...a, sessionId: 'b' }, child],
      [{ ...a, workspaceCwd: '/other' }],
      (session) => session.workspaceCwd + '/' + session.sessionId,
    );
    expect(stacksByIdentity.size).toBe(0);
  });

  it('omits ambiguous IDs from cross-workspace details only', () => {
    const a = member('a', 101, 'main');
    const b = member('b', 102, 'feat/a');
    const c = member('c', 103, 'feat/b');
    const { stackSessions, stacksByIdentity } = deriveSidebarStacks(
      [a, b],
      [
        { ...a, workspaceCwd: '/other' },
        { ...c, workspaceCwd: '/other' },
      ],
      (session) => session.workspaceCwd + '/' + session.sessionId,
    );
    expect(stackSessions).toHaveLength(4);
    expect([...stacksByIdentity.keys()]).toEqual([
      '/tmp/project/b',
      '/other/c',
    ]);
    expect(stacksByIdentity.get('/tmp/project/b')?.stackChain).toEqual([
      'b',
      'c',
    ]);
  });
});
