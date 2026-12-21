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
    const { stackSessions, stacksById } = deriveSidebarStacks(
      sessions,
      [sessions[1]!],
      (session) => session.sessionId,
    );
    expect(stackSessions).toHaveLength(3);
    expect(stacksById.get('b')).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
      stackChain: ['a', 'b', 'c'],
    });
  });
});
