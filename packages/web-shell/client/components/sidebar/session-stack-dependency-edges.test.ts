/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { evaluateStackDependencies } from './session-stack-dependencies';
import { assembleStackDependencyEdges } from './session-stack-dependency-edges';

function pr(
  number: number,
  state: DaemonSessionPrInfo['state'] = 'merged',
): DaemonSessionPrInfo {
  return {
    number,
    state,
    source: 'create',
    url: `https://github.com/acme/widgets/pull/${number}`,
  };
}
function session(
  sessionId: string,
  ...prs: DaemonSessionPrInfo[]
): DaemonSessionSummary {
  return { sessionId, workspaceCwd: '/repo', prs };
}
const first = pr(1);
const second = pr(2, 'open');
const parent = session('a', first, second);
const sibling = session('b', pr(3));
const child = {
  ...pr(4),
  dependsOnPrs: [{ number: 1, url: first.url }],
};
const target = {
  ...session('t', child),
  dependsOnSessionIds: ['b', 'a', 'b', 't'],
};

function summary(
  rows: DaemonSessionSummary[],
  down: DaemonSessionSummary = target,
) {
  return evaluateStackDependencies(assembleStackDependencyEdges(rows, down));
}

describe('assembleStackDependencyEdges', () => {
  it('refines only the matching parent and keeps the other parent once', () => {
    const rows = [target, sibling, parent];
    expect(summary(rows)).toMatchObject({
      state: 'satisfied',
      edges: [
        { upstreamSessionId: 'a', candidates: [first] },
        { upstreamSessionId: 'b', reason: 'merged' },
      ],
    });
    expect(summary([parent, session('b', pr(3, 'open'))])?.state).toBe(
      'blocked',
    );
    expect(summary([parent])).toMatchObject({
      state: 'unknown',
      edges: [
        { reason: 'merged' },
        { upstreamSessionId: 'b', reason: 'missing-pr' },
      ],
    });
  });

  it('keeps fork decisions local to the child and distinct exact PRs per owner', () => {
    const other = {
      ...pr(5),
      source: 'worktree' as const,
      dependsOnPrs: [{ number: second.number, url: second.url }],
    };
    const fork = session('fork', other);
    const rows = [target, fork, parent, sibling];
    expect(summary(rows, fork)?.state).toBe('blocked');
    expect(summary(rows)?.state).toBe('satisfied');
    const duplicate = {
      ...pr(6),
      dependsOnPrs: [{ number: first.number, url: first.url }],
    };
    expect(
      summary(rows, session('both', child, other, duplicate))?.edges.map(
        (e) => e.reason,
      ),
    ).toEqual(['merged', 'open']);
  });

  it('does not use another workspace, repository, or session ID as an exact fallback', () => {
    const remote = { ...parent, workspaceCwd: '/elsewhere' };
    const wrong = session('x', {
      ...first,
      url: first.url.replace('widgets', 'different'),
    });
    const rows = [remote, wrong, sibling];
    expect(summary(rows)).toMatchObject({
      state: 'unknown',
      edges: [
        {
          upstreamSessionId: '',
          upstreamPrRef: child.dependsOnPrs[0],
          reason: 'missing-pr',
        },
        { upstreamSessionId: 'b', reason: 'merged' },
        { upstreamSessionId: 'a', reason: 'missing-pr' },
      ],
    });
    expect(summary([...rows, parent])?.state).toBe('satisfied');
    expect(
      summary([parent, sibling], { ...target, workspaceCwd: undefined })?.state,
    ).toBe('unknown');
  });

  it('uses a local prerequisite without a session loop or borrowing another owner’s snapshot', () => {
    const local = session('t', child, pr(1, 'open'));
    expect(summary([local], local)).toMatchObject({
      state: 'blocked',
      edges: [
        {
          upstreamSessionId: '',
          upstreamPrRef: child.dependsOnPrs[0],
          reason: 'open',
        },
      ],
    });
    expect(summary([parent], local)).toMatchObject({
      state: 'unknown',
      edges: [
        {
          upstreamSessionId: '',
          upstreamPrRef: child.dependsOnPrs[0],
          reason: 'ambiguous-pr',
        },
      ],
    });
    expect(summary([], session('t', child, first))?.state).toBe('satisfied');
  });

  it('keeps reused cross-workspace IDs out of navigation without dropping local evidence', () => {
    const remote = { ...parent, workspaceCwd: '/other' };
    const down = { ...session('t', pr(4)), dependsOnSessionIds: ['a'] };
    expect(summary([parent, remote, sibling], target)).toMatchObject({
      state: 'satisfied',
      edges: [
        { upstreamSessionId: '', candidates: [first] },
        { upstreamSessionId: 'b', reason: 'merged' },
      ],
    });
    expect(summary([session('a', first), remote], down)).toMatchObject({
      state: 'satisfied',
      edges: [{ upstreamSessionId: '', reason: 'merged' }],
    });
    expect(
      summary(
        [
          session('a', {
            ...first,
            url: first.url.replace('/pull/', '/PULL/'),
          }),
        ],
        down,
      ),
    ).toMatchObject({
      state: 'unknown',
      edges: [{ reason: 'missing-pr' }],
    });
  });

  it('does not assume an owner for duplicate PR claims or duplicate local rows', () => {
    expect(
      summary([parent, session('other', first)], session('t', child))?.edges,
    ).toMatchObject([{ upstreamSessionId: '', reason: 'ambiguous-pr' }]);
    expect(summary([parent, sibling, session('b')])?.state).toBe('unknown');
  });

  it.each(['review', 'verify'] as const)(
    'excludes %s on both sides even without source',
    (role) => {
      const down = { ...child, role };
      expect(summary([parent], session('t', down))).toBeUndefined();
      const ignored = [
        { ...first, role },
        { ...first, role, source: undefined },
      ];
      expect(
        summary([session('a', ...ignored), sibling])?.edges.map(
          (e) => e.reason,
        ),
      ).toEqual(['missing-pr', 'merged', 'missing-pr']);
      expect(summary([parent, session('b', pr(3), ...ignored)])?.state).toBe(
        'satisfied',
      );
    },
  );

  it('counts equivalent stored URLs once but keeps conflicting snapshots unknown', () => {
    const alias = { ...first, url: `${first.url}/?view=1` };
    for (const prs of [[alias], [first, alias]]) {
      expect(summary([session('a', ...prs), sibling])?.edges).toMatchObject([
        { upstreamSessionId: 'a', reason: 'merged' },
        { upstreamSessionId: 'b', reason: 'merged' },
      ]);
    }
    const conflict = session('a', first, { ...alias, state: 'open' });
    expect(summary([conflict, sibling])?.edges).toMatchObject([
      { upstreamSessionId: 'a', reason: 'ambiguous-pr' },
      { upstreamSessionId: 'b', reason: 'merged' },
    ]);
  });

  it('does not give another delivery the session verdict', () => {
    const five = pr(5, 'open');
    const down = {
      ...session('t', child, five),
      dependsOnSessionIds: ['a'],
    };
    expect(summary([parent], down)).toMatchObject({
      state: 'satisfied',
      edges: [{ upstreamSessionId: 'a', candidates: [first] }],
    });
    expect(summary([parent], { ...down, prs: [five] })).toMatchObject({
      state: 'unknown',
      edges: [{ reason: 'ambiguous-pr', candidates: [first, second] }],
    });
    expect(summary([parent], session('t', five))).toBeUndefined();
  });

  it('distinguishes stored aliases from declarations and session-only evidence', () => {
    for (const suffix of ['/files', '/commits', '.diff', '.patch']) {
      const alias = { ...first, url: first.url + suffix };
      const rows = [session('a', alias)];
      expect(summary(rows, session('t', child))?.state).toBe('satisfied');
      const invalid = {
        ...pr(4),
        dependsOnPrs: [{ number: alias.number, url: alias.url }],
      };
      expect(summary(rows, session('t', invalid))).toBeUndefined();
      const coarse = { ...session('t', pr(4)), dependsOnSessionIds: ['a'] };
      expect(summary(rows, coarse)?.state).toBe(
        suffix.startsWith('/') ? 'satisfied' : 'unknown',
      );
    }
  });

  it('matches legacy and equivalent stored owners without relaxing declarations', () => {
    const legacy = { ...first, source: undefined };
    expect(summary([session('a', legacy)], session('t', child))?.state).toBe(
      'satisfied',
    );
    for (const url of [
      'http://github.com/acme/widgets/pull/1',
      'https://github.com/acme/widgets/PULL/1/files',
      'https://github.com/acme/widgets/pull/1.DIFF',
    ]) {
      const owner = { ...first, url };
      const rows = [session('a', owner)];
      expect(summary(rows, session('t', child))?.state).toBe('satisfied');
      const invalid = { ...pr(4), dependsOnPrs: [{ number: 1, url }] };
      expect(summary(rows, session('t', invalid))).toBeUndefined();
    }
    const leadingZero = {
      ...first,
      url: 'https://github.com/acme/widgets/pull/01',
    };
    expect(
      summary([session('a', leadingZero)], session('t', child)),
    ).toMatchObject({
      state: 'unknown',
      edges: [{ upstreamPrRef: child.dependsOnPrs[0], reason: 'missing-pr' }],
    });
  });

  it('ignores malformed session dependency metadata like A1', () => {
    const withIds = (dependsOnSessionIds: unknown) =>
      ({ ...session('t'), dependsOnSessionIds }) as DaemonSessionSummary;
    expect(summary([parent], withIds('a'))).toBeUndefined();
    expect(summary([parent], withIds(42))).toBeUndefined();
    expect(summary([session('a', first)], withIds(['a', 123]))).toMatchObject({
      state: 'satisfied',
      edges: [{ upstreamSessionId: 'a', reason: 'merged' }],
    });
  });

  it('requires an identifiable HTTPS delivery to declare an exact edge', () => {
    expect(
      summary([parent], session('t', { ...child, source: undefined })),
    ).toBeUndefined();
    for (const url of [
      child.url.replace('https:', 'http:'),
      child.url.replace('github.com', 'GITHUB.COM'),
      child.url.replace('/pull/', '/pulls/'),
      `${child.url}/`,
      child.url.replace('/pull/4', '/pull/04'),
      `${child.url}/not-a-pr-path`,
      `${child.url}?tab=files`,
    ]) {
      expect(
        summary([parent], session('t', { ...child, url })),
      ).toBeUndefined();
    }
  });

  it('ignores malformed exact declarations without losing session edges', () => {
    for (const dependsOnPrs of [
      [
        { number: 1, url: first.url },
        { number: 2, url: second.url },
      ],
      [{ number: 9, url: first.url }],
      [{ number: 1, url: `${first.url}?tab=files` }],
      [{ number: 1, url: first.url.replace('https:', 'http:') }],
      [{ number: 1, url: `${first.url}/` }],
      [{ number: 1, url: first.url.replace('github.com', 'GITHUB.COM') }],
      [{ number: 1, url: 'https://github.com/acme/widgets/pull/01' }],
      [{ number: 1, url: 'https://github..com/acme/widgets/pull/1' }],
      [{ number: 1, url: first.url, extra: true }],
      [Object.create({ number: 1, url: first.url })],
      [{ number: 4, url: pr(4).url }],
    ]) {
      const delivery = { ...pr(4), dependsOnPrs };
      const down = { ...session('t', delivery), dependsOnSessionIds: ['b'] };
      expect(summary([parent, sibling], down)?.edges).toMatchObject([
        { upstreamSessionId: 'b', reason: 'merged' },
      ]);
    }
  });

  it('accepts legacy stored owners and counts legacy candidates before repository checks', () => {
    const legacy = { ...first, source: undefined };
    const wrong = { ...second, url: second.url.replace('widgets', 'other') };
    expect(summary([session('a', legacy)], session('t', child))?.state).toBe(
      'satisfied',
    );
    const down = { ...session('t', pr(4)), dependsOnSessionIds: ['a'] };
    expect(summary([session('a', legacy)], down)?.state).toBe('satisfied');
    expect(summary([session('a', wrong)], down)?.state).toBe('unknown');
    expect(summary([session('a', legacy, wrong)], down)?.edges[0]?.reason).toBe(
      'ambiguous-pr',
    );
  });
});
