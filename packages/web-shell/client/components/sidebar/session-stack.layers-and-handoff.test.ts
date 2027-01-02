// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { deriveSessionStacks } from './session-stack';
import {
  collectStackDownstream,
  deriveStackLifecycle,
  pendingRetarget,
  resolveStackUpstream,
  type StackSession,
} from './session-stack-lifecycle';
import { deriveSessionPrStackRetargetContext } from './session-pr-stack-context';

const REPO = 'https://github.com/qwenlm/qwen-code';
const SHA_A = '1111111111111111111111111111111111111111';
const SHA_B = '2222222222222222222222222222222222222222';

function pr(
  number: number,
  patch: Partial<DaemonSessionPrInfo> = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `${REPO}/pull/${number}`,
    state: 'open',
    source: 'create',
    ...patch,
  };
}

function session(
  sessionId: string,
  patch: Partial<StackSession> = {},
): StackSession {
  return {
    sessionId,
    workspaceCwd: '/repo',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...patch,
  };
}

describe('deriveSessionStacks — topological layer numbering', () => {
  it('assigns parallel fan-out branches the same layer independent of page order', () => {
    const base = session('base', {
      prs: [pr(23643, { headRefName: 'feat/base', baseRefName: 'main' })],
    });
    const r4 = session('r4', {
      prs: [pr(23649, { headRefName: 'feat/r4', baseRefName: 'feat/base' })],
    });
    const r3 = session('r3', {
      prs: [pr(23652, { headRefName: 'feat/r3', baseRefName: 'feat/base' })],
    });

    for (const page of [
      [r4, base, r3],
      [r3, base, r4],
      [base, r3, r4],
    ]) {
      const stacks = deriveSessionStacks(page);
      expect(stacks.get('base')).toMatchObject({
        stackPosition: 1,
        stackSize: 2,
      });
      expect(stacks.get('r4')).toMatchObject({
        stackPosition: 2,
        stackSize: 2,
        upstreamSessionIds: ['base'],
      });
      expect(stacks.get('r3')).toMatchObject({
        stackPosition: 2,
        stackSize: 2,
        upstreamSessionIds: ['base'],
      });
    }
  });

  it('assigns fan-in roots layer 1 and their dependent layer 2', () => {
    const left = session('left');
    const right = session('right');
    const merged = session('merged', {
      dependsOnSessionIds: ['left', 'right'],
    });
    const stacks = deriveSessionStacks([left, right, merged]);

    expect(stacks.get('left')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
    });
    expect(stacks.get('right')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
    });
    expect(stacks.get('merged')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
    });
  });

  it('numbers a diamond by layer (1/3, 2/3, 2/3, 3/3)', () => {
    const base = session('base', {
      prs: [pr(100, { headRefName: 'feat/base', baseRefName: 'main' })],
    });
    const left = session('left', {
      prs: [pr(101, { headRefName: 'feat/left', baseRefName: 'feat/base' })],
    });
    const right = session('right', {
      prs: [pr(102, { headRefName: 'feat/right', baseRefName: 'feat/base' })],
    });
    const top = session('top', {
      prs: [pr(103, { headRefName: 'feat/top', baseRefName: 'feat/left' })],
      dependsOnSessionIds: ['right'],
    });

    const stacks = deriveSessionStacks([top, right, left, base]);
    expect(stacks.get('base')).toMatchObject({
      stackPosition: 1,
      stackSize: 3,
    });
    expect(stacks.get('left')).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
    });
    expect(stacks.get('right')).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
    });
    expect(stacks.get('top')).toMatchObject({ stackPosition: 3, stackSize: 3 });
  });

  it('orders asymmetric fork chains monotonically by layer', () => {
    const a = session('a', {
      prs: [pr(1, { headRefName: 'feat/a', baseRefName: 'main' })],
    });
    const b = session('b', {
      prs: [pr(2, { headRefName: 'feat/b', baseRefName: 'feat/a' })],
    });
    const c = session('c', {
      prs: [pr(3, { headRefName: 'feat/c', baseRefName: 'feat/b' })],
    });
    const d = session('d', {
      prs: [pr(4, { headRefName: 'feat/d', baseRefName: 'feat/a' })],
    });

    // Even when `c` (layer 3) precedes `d` (layer 2) on the page, stackChain
    // keeps all layer-2 nodes ahead of layer-3 nodes.
    const stacks = deriveSessionStacks([c, b, a, d]);
    expect(stacks.get('a')).toMatchObject({
      stackPosition: 1,
      stackSize: 3,
      stackChain: ['a', 'b', 'd', 'c'],
    });
    expect(stacks.get('b')).toMatchObject({ stackPosition: 2, stackSize: 3 });
    expect(stacks.get('d')).toMatchObject({ stackPosition: 2, stackSize: 3 });
    expect(stacks.get('c')).toMatchObject({ stackPosition: 3, stackSize: 3 });
  });
});

describe('parent-to-child PR handoff and duplicate owner deduplication', () => {
  it('excludes a parent whose PR was handed off to its child and resolves parallel children to 1/2, 2/2, 2/2', () => {
    const parent = session('5f73cdd8', {
      worktree: { slug: 'wt-p', path: '/wt/p', branch: '', baseBranch: 'main' },
      prs: [
        pr(23643, {
          source: 'create',
          headRefName: 'feat/web-shell-stack-retarget',
          baseRefName: 'main',
        }),
      ],
    });
    const childOwner = session('a799af71', {
      parentSessionId: '5f73cdd8',
      worktree: {
        slug: 'wt-c1',
        path: '/wt/c1',
        branch: '',
        baseBranch: 'feat/web-shell-stack-retarget',
      },
      prs: [
        pr(23643, {
          source: 'worktree',
          headRefName: 'feat/web-shell-stack-retarget',
          baseRefName: 'main',
        }),
      ],
    });
    const r4 = session('ca607482', {
      parentSessionId: '5f73cdd8',
      worktree: {
        slug: 'wt-r4',
        path: '/wt/r4',
        branch: '',
        baseBranch: 'feat/web-shell-stack-retarget',
        baseCommit: SHA_A,
      },
      prs: [
        pr(23649, {
          headRefName: 'feat/web-shell-stack-retarget-progress',
          baseRefName: 'feat/web-shell-stack-retarget',
        }),
      ],
    });
    const r3 = session('2a401049', {
      parentSessionId: '5f73cdd8',
      worktree: {
        slug: 'wt-r3',
        path: '/wt/r3',
        branch: '',
        baseBranch: 'feat/web-shell-stack-retarget',
        baseCommit: SHA_A,
      },
      prs: [
        pr(23652, {
          headRefName: 'feat/web-shell-stack-retarget-popup',
          baseRefName: 'feat/web-shell-stack-retarget',
        }),
      ],
    });

    const page = [r4, parent, childOwner, r3];
    const stacks = deriveSessionStacks(page);

    expect(stacks.has('5f73cdd8')).toBe(false);
    expect(stacks.get('a799af71')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
      upstreamSessionIds: [],
      downstreamSessionIds: ['2a401049', 'ca607482'],
      stackChain: ['a799af71', 'ca607482', '2a401049'],
    });
    expect(stacks.get('ca607482')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['a799af71'],
    });
    expect(stacks.get('2a401049')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['a799af71'],
    });

    // Even though '5f73cdd8' < 'a799af71' lexicographically, lifecycle and
    // retarget context resolve to the dedicated child owner.
    expect(resolveStackUpstream(page, r4)?.sessionId).toBe('a799af71');
    expect(resolveStackUpstream(page, r3)?.sessionId).toBe('a799af71');
    expect(resolveStackUpstream(page, childOwner)).toBeUndefined();

    const context = deriveSessionPrStackRetargetContext(page, r4, r4.prs![0]!, {
      defaultBranch: 'main',
    });
    expect(context.upstreamSession?.sessionId).toBe('a799af71');
    expect(context.upstreamPr?.number).toBe(23643);
  });

  it('triggers retarget from the child owner after merge even when the handed-off parent still has a stale open snapshot', () => {
    const parent = session('5f73cdd8', {
      prs: [
        pr(23643, {
          state: 'open',
          headRefName: 'feat/base',
          baseRefName: 'main',
        }),
      ],
    });
    const childOwner = session('a799af71', {
      parentSessionId: '5f73cdd8',
      prs: [
        pr(23643, {
          source: 'worktree',
          state: 'merged',
          headRefName: 'feat/base',
          baseRefName: 'main',
        }),
      ],
    });
    const r4 = session('ca607482', {
      parentSessionId: '5f73cdd8',
      prs: [
        pr(23649, {
          state: 'open',
          headRefName: 'feat/r4',
          baseRefName: 'feat/base',
        }),
      ],
    });

    const page = [parent, childOwner, r4];
    expect(deriveStackLifecycle(page, r4)).toMatchObject({
      state: 'upstream-merged-retarget',
      upstream: childOwner,
    });
    expect(pendingRetarget(page, r4)).toMatchObject({
      from: 'feat/base',
      to: 'main',
    });
    expect(collectStackDownstream(page, parent)).toEqual([]);
    expect(
      collectStackDownstream(page, childOwner).map((d) => d.target.sessionId),
    ).toEqual(['ca607482']);
  });

  it('suppresses a handed-off parent worktree branch even when the parent PR snapshot lacks headRefName', () => {
    const parent = session('parent', {
      worktree: {
        slug: 'wt-p',
        path: '/wt/p',
        branch: 'feat/base',
        baseBranch: 'main',
      },
      prs: [pr(23643)],
    });
    const childOwner = session('child-owner', {
      parentSessionId: 'parent',
      worktree: {
        slug: 'wt-c1',
        path: '/wt/c1',
        branch: 'work/pr-23643',
        baseBranch: 'feat/base',
      },
      prs: [
        pr(23643, {
          source: 'worktree',
          headRefName: 'feat/base',
          baseRefName: 'main',
        }),
      ],
    });
    const downstream = session('downstream', {
      parentSessionId: 'parent',
      worktree: {
        slug: 'wt-d',
        path: '/wt/d',
        branch: 'feat/down',
        baseBranch: 'feat/base',
      },
      prs: [
        pr(23649, {
          headRefName: 'feat/down',
          baseRefName: 'feat/base',
        }),
      ],
    });

    const page = [parent, childOwner, downstream];
    const stacks = deriveSessionStacks(page);
    expect(stacks.has('parent')).toBe(false);
    expect(stacks.get('child-owner')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
      upstreamSessionIds: [],
      downstreamSessionIds: ['downstream'],
    });
    expect(stacks.get('downstream')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['child-owner'],
    });
    expect(resolveStackUpstream(page, childOwner)).toBeUndefined();
    expect(resolveStackUpstream(page, downstream)?.sessionId).toBe(
      'child-owner',
    );
  });

  it('removes a handed-off middle parent on both upstream and downstream sides', () => {
    const base = session('s0', {
      worktree: { slug: 's0', path: '/wt/s0', branch: 'feat/0' },
      prs: [
        pr(10, {
          state: 'merged',
          headRefName: 'feat/0',
          baseRefName: 'main',
        }),
      ],
    });
    const parent = session('parent', {
      worktree: {
        slug: 'p',
        path: '/wt/p',
        branch: 'feat/1',
        baseBranch: 'feat/0',
      },
      prs: [pr(11, { headRefName: 'feat/1', baseRefName: 'feat/0' })],
    });
    const child = session('child', {
      parentSessionId: 'parent',
      worktree: {
        slug: 'c',
        path: '/wt/c',
        branch: 'work/11',
        baseBranch: 'feat/1',
      },
      prs: [
        pr(11, {
          source: 'worktree',
          headRefName: 'feat/1',
          baseRefName: 'feat/0',
        }),
      ],
    });
    const top = session('top', {
      parentSessionId: 'parent',
      prs: [pr(12, { headRefName: 'feat/2', baseRefName: 'feat/1' })],
    });

    const page = [base, parent, child, top];
    const stacks = deriveSessionStacks(page);
    expect(stacks.has('parent')).toBe(false);
    expect(stacks.get('s0')).toMatchObject({
      stackPosition: 1,
      stackSize: 3,
      stackChain: ['s0', 'child', 'top'],
    });
    expect(stacks.get('child')).toMatchObject({
      stackPosition: 2,
      stackSize: 3,
      upstreamSessionIds: ['s0'],
      downstreamSessionIds: ['top'],
    });
    expect(stacks.get('top')).toMatchObject({
      stackPosition: 3,
      stackSize: 3,
      upstreamSessionIds: ['child'],
    });
    // Child is recognized as unique owner for retarget; handed-off parent is not.
    expect(pendingRetarget(page, child)).toMatchObject({
      from: 'feat/0',
      to: 'main',
    });
    expect(pendingRetarget(page, parent)).toBeUndefined();
  });

  it('keeps a parent non-handed-off PR active when only another PR was handed off', () => {
    const parent = session('parent', {
      prs: [
        pr(10, { headRefName: 'feat/handed', baseRefName: 'main' }),
        pr(20, { headRefName: 'feat/kept', baseRefName: 'main' }),
      ],
    });
    const child = session('child', {
      parentSessionId: 'parent',
      prs: [
        pr(10, {
          source: 'worktree',
          headRefName: 'feat/handed',
          baseRefName: 'main',
        }),
      ],
    });
    const onKept = session('on-kept', {
      prs: [pr(21, { headRefName: 'feat/on-kept', baseRefName: 'feat/kept' })],
    });
    const onHanded = session('on-handed', {
      prs: [
        pr(11, { headRefName: 'feat/on-handed', baseRefName: 'feat/handed' }),
      ],
    });

    const stacks = deriveSessionStacks([parent, child, onKept, onHanded]);
    expect(stacks.get('on-kept')?.upstreamSessionIds).toEqual(['parent']);
    expect(stacks.get('on-handed')?.upstreamSessionIds).toEqual(['child']);
    expect(stacks.get('parent')?.stackChain).toEqual(['parent', 'on-kept']);
    expect(stacks.get('child')?.stackChain).toEqual(['child', 'on-handed']);
  });

  it('does not treat a child review or verify binding as a PR handoff', () => {
    for (const patch of [
      { source: 'review' as const },
      { role: 'review' as const },
      { role: 'verify' as const },
    ]) {
      const parent = session('parent', {
        prs: [pr(10, { headRefName: 'feat/a', baseRefName: 'main' })],
      });
      const reviewer = session('reviewer', {
        parentSessionId: 'parent',
        prs: [pr(10, { headRefName: 'feat/a', baseRefName: 'main', ...patch })],
      });
      const down = session('down', {
        prs: [pr(11, { headRefName: 'feat/b', baseRefName: 'feat/a' })],
      });
      const stacks = deriveSessionStacks([parent, reviewer, down]);
      expect(stacks.get('down')?.upstreamSessionIds).toEqual(['parent']);
      expect(stacks.has('reviewer')).toBe(false);
    }
  });

  it('resolves explicit dependsOnPrs to the child after parent handoff', () => {
    const upstream = pr(30, {
      source: 'create',
      headRefName: 'feat/30',
      baseRefName: 'main',
    });
    const parent = session('parent', { prs: [upstream] });
    const child = session('child', {
      parentSessionId: 'parent',
      prs: [{ ...upstream, source: 'worktree' }],
    });
    const down = session('down', {
      prs: [
        pr(31, {
          source: 'create',
          headRefName: 'feat/31',
          baseRefName: 'main',
          dependsOnPrs: [{ number: 30, url: upstream.url }],
        }),
      ],
    });

    const page = [parent, child, down];
    const stacks = deriveSessionStacks(page);
    expect(stacks.has('parent')).toBe(false);
    expect(stacks.get('down')?.upstreamSessionIds).toEqual(['child']);
    expect(resolveStackUpstream(page, down)?.sessionId).toBe('child');
  });

  it('handles grandparent handoff and guards against malformed parentSessionId cycles', () => {
    const gp = session('gp', {
      prs: [pr(40, { headRefName: 'feat/40', baseRefName: 'main' })],
    });
    const mid = session('mid', { parentSessionId: 'gp' });
    const leaf = session('leaf', {
      parentSessionId: 'mid',
      prs: [
        pr(40, {
          source: 'worktree',
          headRefName: 'feat/40',
          baseRefName: 'main',
        }),
      ],
    });
    const down = session('down', {
      prs: [pr(41, { headRefName: 'feat/41', baseRefName: 'feat/40' })],
    });
    expect(
      deriveSessionStacks([gp, mid, leaf, down]).get('down')
        ?.upstreamSessionIds,
    ).toEqual(['leaf']);

    // Cyclic parentSessionId metadata must never drop every owner or loop.
    const a = session('a', {
      parentSessionId: 'b',
      prs: [pr(50, { headRefName: 'feat/50', baseRefName: 'main' })],
    });
    const b = session('b', {
      parentSessionId: 'a',
      prs: [pr(50, { headRefName: 'feat/50', baseRefName: 'main' })],
    });
    const c = session('c', {
      prs: [pr(51, { headRefName: 'feat/51', baseRefName: 'feat/50' })],
    });
    const cyclicStacks = deriveSessionStacks([b, a, c]);
    expect(cyclicStacks.get('c')?.upstreamSessionIds).toEqual(['a']);
    expect(cyclicStacks.has('b')).toBe(false);
  });

  it('collapses unrelated duplicate sessions for the same PR into one canonical stack owner', () => {
    const a = session('a', {
      prs: [
        pr(60, {
          headRefName: 'feat/60',
          baseRefName: 'main',
          activity: { observedAt: '2027-01-01T00:00:00Z', headSha: SHA_B },
        }),
      ],
    });
    const b = session('b', {
      prs: [
        pr(60, {
          source: 'worktree',
          headRefName: 'feat/60',
          baseRefName: 'main',
          activity: { observedAt: '2027-01-01T00:00:00Z', headSha: SHA_B },
        }),
      ],
    });
    const c = session('c', {
      prs: [pr(61, { headRefName: 'feat/61', baseRefName: 'feat/60' })],
    });

    const stacks = deriveSessionStacks([b, a, c]);
    expect(stacks.has('b')).toBe(false);
    expect(stacks.get('a')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
      stackChain: ['a', 'c'],
    });
    expect(stacks.get('c')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
      upstreamSessionIds: ['a'],
    });
    expect(resolveStackUpstream([b, a, c], c)?.sessionId).toBe('a');
  });

  it('keeps distinct PRs sharing a recycled branch name observable in the stack', () => {
    const oldOwner = session('old', {
      prs: [
        pr(70, {
          state: 'merged',
          headRefName: 'feat/reused',
          baseRefName: 'main',
        }),
      ],
    });
    const newOwner = session('new', {
      prs: [
        pr(71, {
          state: 'open',
          headRefName: 'feat/reused',
          baseRefName: 'main',
        }),
      ],
    });
    const down = session('down', {
      prs: [pr(72, { headRefName: 'feat/down', baseRefName: 'feat/reused' })],
    });

    const stacks = deriveSessionStacks([oldOwner, newOwner, down]);
    expect(stacks.get('down')?.upstreamSessionIds).toEqual(['new', 'old']);
    expect(stacks.get('old')).toMatchObject({ stackPosition: 1, stackSize: 2 });
    expect(stacks.get('new')).toMatchObject({ stackPosition: 1, stackSize: 2 });
    expect(stacks.get('down')).toMatchObject({
      stackPosition: 2,
      stackSize: 2,
    });
  });

  it('does not hand off across workspaces even if session ids collide', () => {
    const parent = session('parent', {
      workspaceCwd: '/w1',
      prs: [pr(80, { headRefName: 'feat/80', baseRefName: 'main' })],
    });
    const otherChild = session('child', {
      workspaceCwd: '/w2',
      parentSessionId: 'parent',
      prs: [pr(80, { headRefName: 'feat/80', baseRefName: 'main' })],
    });
    const down = session('down', {
      workspaceCwd: '/w1',
      prs: [pr(81, { headRefName: 'feat/81', baseRefName: 'feat/80' })],
    });

    const page = [parent, otherChild, down];
    expect(resolveStackUpstream(page, down)?.sessionId).toBe('parent');
    expect(deriveSessionStacks(page).get('down')?.upstreamSessionIds).toEqual([
      'parent',
    ]);
  });

  it('attributes open downstream PR notices to the active child owner after handoff', () => {
    const base = session('base', {
      prs: [pr(90, { headRefName: 'feat/base', baseRefName: 'main' })],
    });
    const parent = session('parent', {
      prs: [pr(91, { headRefName: 'feat/child', baseRefName: 'feat/base' })],
    });
    const child = session('child', {
      parentSessionId: 'parent',
      prs: [
        pr(91, {
          source: 'worktree',
          headRefName: 'feat/child',
          baseRefName: 'feat/base',
        }),
      ],
    });
    const context = deriveSessionPrStackRetargetContext(
      [base, parent, child],
      base,
      base.prs![0]!,
      { defaultBranch: 'main' },
    );
    expect(context.downstreamOpenPrs).toEqual([
      expect.objectContaining({
        sessionId: 'child',
        prNumber: 91,
      }),
    ]);
  });
});
