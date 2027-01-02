// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type {
  DaemonSessionPrInfo,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import {
  deriveSessionStacks,
  sameStackPrSnapshot,
  selectStackMemberDeliveryPr,
  sortSessionStackSiblings,
  stackDeliveryUrl,
  trimmedBranch,
  type SessionStackInfo,
} from './session-stack';
import { deriveStackLifecycle } from './session-stack-lifecycle';
import {
  buildSessionStackDetails,
  sessionStackEntryLabel,
} from './SessionTreeControls';

const REPO = 'https://github.com/o/r';

function pr(
  number: number,
  refs: { head?: string; base?: string; repo?: string } = {},
): DaemonSessionPrInfo {
  return {
    number,
    url: `${refs.repo ?? REPO}/pull/${number}`,
    ...(refs.head ? { headRefName: refs.head } : {}),
    ...(refs.base ? { baseRefName: refs.base } : {}),
  };
}

function session(
  sessionId: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: '/w',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    displayName: sessionId,
    ...patch,
  };
}

const chainOf = (stacks: Map<string, SessionStackInfo>, id: string) =>
  stacks.get(id)?.stackChain;

describe('sameStackPrSnapshot', () => {
  const base: DaemonSessionPrInfo = {
    number: 2,
    url: `${REPO}/pull/2`,
    source: 'create',
    activity: { observedAt: '2026-01-01T00:00:00.000Z', headSha: 'not-a-sha' },
  };
  it('compares invalid head observations verbatim instead of collapsing them', () => {
    expect(
      sameStackPrSnapshot(base, {
        ...base,
        activity: { ...base.activity!, headSha: 'still-not-a-sha' },
      }),
    ).toBe(false);
    expect(
      sameStackPrSnapshot(base, {
        ...base,
        activity: { ...base.activity!, headSha: 'NOT-A-SHA' },
      }),
    ).toBe(true);
  });

  it('treats blank snapshot branch refs like absent ones', () => {
    expect(
      sameStackPrSnapshot(
        { ...base, headRefName: '   ' },
        { ...base, headRefName: undefined },
      ),
    ).toBe(true);
  });

  it('keeps rejected snapshot refs distinct instead of collapsing them', () => {
    expect(
      sameStackPrSnapshot(
        { ...base, headRefName: '\ufefffeat/a' },
        { ...base, headRefName: '\u00a0feat/b' },
      ),
    ).toBe(false);
    expect(
      sameStackPrSnapshot(
        { ...base, headRefName: '\ufefffeat/a' },
        { ...base, headRefName: undefined },
      ),
    ).toBe(false);
    for (const hidden of ['\ufeff', '\u3000', '\u00a0']) {
      expect(
        sameStackPrSnapshot(
          { ...base, headRefName: hidden },
          { ...base, headRefName: undefined },
        ),
      ).toBe(false);
    }
  });
});

describe('unsafe stack branch refs', () => {
  it.each([
    '\ufeff',
    '\u00a0',
    '\u3000',
    '\u2028',
    '\u3164',
    '\ufe0f',
    '\ud800',
  ])(
    'does not derive a stack edge by trimming %s from an upstream head',
    (prefix) => {
      const parent = session('parent', {
        prs: [pr(1, { head: `${prefix}feat/parent`, base: 'main' })],
      });
      const child = session('child', {
        prs: [pr(2, { head: 'feat/child', base: 'feat/parent' })],
      });
      expect(deriveSessionStacks([parent, child]).size).toBe(0);
      expect(deriveStackLifecycle([parent, child], child)).toBeUndefined();
      const clean = pr(1, { head: 'feat/parent', base: 'main' });
      expect(
        sameStackPrSnapshot(clean, { ...clean, baseRefName: `${prefix}main` }),
      ).toBe(false);
      expect(
        sameStackPrSnapshot(
          parent.prs![0]!,
          pr(1, { head: 'feat/parent', base: 'main' }),
        ),
      ).toBe(false);
    },
  );

  it.each([
    'feat\u0001parent',
    ' \u3000feat/parent',
    'feat/parent\u3000 ',
    '\u3000feat/parent',
    'feat/parent\u3000',
  ])('rejects control or padded hybrid ref %j', (value) => {
    expect(trimmedBranch(value)).toBeUndefined();
  });

  it('keeps an allowed interior non-breaking space', () => {
    expect(trimmedBranch('feat\u00a0parent')).toBe('feat\u00a0parent');
  });

  it.each(['\ufeff', '\u3000'])(
    'does not derive a worktree stack edge from a %j padded baseBranch',
    (prefix) => {
      const parent = session('parent', {
        worktree: {
          slug: 'p',
          path: '/wt/p',
          branch: 'feat/parent',
          baseBranch: 'main',
        },
      });
      const child = session('child', {
        worktree: {
          slug: 'c',
          path: '/wt/c',
          branch: 'feat/child',
          baseBranch: `${prefix}feat/parent`,
        },
      });
      expect(deriveSessionStacks([parent, child]).size).toBe(0);
      expect(deriveStackLifecycle([parent, child], child)).toBeUndefined();
    },
  );

  it.each(['\ufeff', '\u3000', '\u00a0'])(
    'fails closed when the target PR has an unsafe head or base (%j)',
    (prefix) => {
      const parent = session('parent', {
        worktree: {
          slug: 'p',
          path: '/wt/p',
          branch: 'feat/parent',
          baseBranch: 'main',
        },
        prs: [pr(1, { head: 'feat/parent', base: 'main' })],
      });
      for (const refs of [
        { head: `${prefix}feat/child`, base: 'feat/parent' },
        { head: 'feat/child', base: `${prefix}feat/parent` },
        { head: prefix, base: 'feat/parent' },
        { head: 'feat/child', base: prefix },
      ]) {
        const child = session('child', {
          worktree: {
            slug: 'c',
            path: '/wt/c',
            branch: 'feat/child',
            baseBranch: 'feat/parent',
          },
          prs: [pr(2, refs)],
        });
        expect(deriveSessionStacks([parent, child]).size).toBe(0);
        expect(deriveStackLifecycle([parent, child], child)).toBeUndefined();
      }
    },
  );

  it.each(['\ufeff', '\u3000', '\u00a0', '\u2028'])(
    'does not fall back to an older PR base when the newest base is hidden-only (%j)',
    (hidden) => {
      const parent = session('parent', {
        prs: [pr(1, { head: 'feat/parent', base: 'main' })],
      });
      const child = session('child', {
        prs: [
          pr(2, { head: 'feat/child', base: 'feat/parent' }),
          pr(3, { head: 'feat/child2', base: hidden }),
        ],
      });
      expect(deriveSessionStacks([parent, child]).size).toBe(0);
      expect(deriveStackLifecycle([parent, child], child)).toBeUndefined();
    },
  );
});

it('does not fall back to an older PR base when the newest base is unsafe', () => {
  const parent = session('parent', {
    prs: [pr(1, { head: 'feat/parent', base: 'main' })],
  });
  const child = session('child', {
    prs: [
      pr(2, { head: 'feat/child-old', base: 'feat/parent' }),
      pr(3, { head: 'feat/child-new', base: 'feat/par\u200bent' }),
    ],
  });
  expect(deriveSessionStacks([parent, child]).get('child')).toBeUndefined();
  expect(deriveStackLifecycle([parent, child], child)).toBeUndefined();
});

describe('stackDeliveryUrl', () => {
  it.each([
    ['PULL/42', 'pull/42'],
    ['Pull/42/CHECKS/?tab=ci#summary', 'pull/42'],
    ['pull/42/files?diff=split#file', 'pull/42/files?diff=split#file'],
    ['pull/42/commits', 'pull/42/commits'],
    ['pull/42.patch?download=1', 'pull/42'],
    ['pull/42/files//?view=1', 'pull/42/files?view=1'],
    ['pull/42/checks//', 'pull/42'],
    ['pull/42.DIFF#top', 'pull/42'],
    ['pull/43.patch', 'pull/43.patch'],
    ['pull/42.patch/extra', 'pull/42.patch/extra'],
    ['pull/42/checks/123', 'pull/42/checks/123'],
    ['pull/43/checks', 'pull/43/checks'],
  ])('opens %s as %s', (path, expected) => {
    const repo = 'http://ghe.example.org:8080/Org/Repo';
    expect(stackDeliveryUrl({ url: `${repo}/${path}`, number: 42 })).toBe(
      `${repo}/${expected}`,
    );
  });
});

describe('exact PR dependencies', () => {
  const upstream = { ...pr(3), source: 'worktree' as const };
  const downstream = {
    ...pr(2),
    source: 'create' as const,
    dependsOnPrs: [pr(3, { repo: 'https://github.com/O/R' })],
  };
  const child = session('child', {
    prs: [downstream, { ...pr(9), source: 'create' }],
    dependsOnSessionIds: ['legacy'],
  });
  it('matches the exact owner independently of binding order and legacy edges', () => {
    const stacks = deriveSessionStacks([
      child,
      session('legacy'),
      session('parent', { prs: [upstream, pr(7)] }),
      session('other', {
        prs: [{ ...upstream, url: 'https://github.com/o/s/pull/3' }],
      }),
      session('review', { prs: [{ ...upstream, source: 'review' }] }),
      session('verify', { prs: [{ ...upstream, role: 'verify' }] }),
      session('remote', { workspaceCwd: '/other', prs: [upstream] }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual([
      'legacy',
      'parent',
    ]);
  });
  it('matches an owner binding stored with an equivalent URL variant', () => {
    const stacks = deriveSessionStacks([
      session('child', { prs: [downstream] }),
      session('parent', {
        prs: [{ ...upstream, url: `${upstream.url}/?view=1` }],
      }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it.each([
    'http://github.com/o/r/pull/3',
    'https://github.com/o/r/PULL/3/files',
    'https://github.com/o/r/pull/3.DIFF',
  ])('matches an owner binding stored with URL variant %s', (url) => {
    const stacks = deriveSessionStacks([
      session('child', { prs: [downstream] }),
      session('parent', { prs: [{ ...upstream, url }] }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it('keeps stack edges across duplicate records inside one workspace', () => {
    const stacks = deriveSessionStacks([
      session('parent', { prs: [upstream] }),
      session('parent', { prs: [upstream] }),
      session('child', { prs: [downstream] }),
    ]);
    const childStack = stacks.get('child');
    expect(childStack).toMatchObject({
      upstreamSessionIds: ['parent'],
      stackChain: ['parent', 'child'],
      stackSize: 2,
      stackPosition: 2,
    });
    expect(childStack?.stackMembers.map((member) => member.sessionId)).toEqual([
      'parent',
      'child',
    ]);
    const siblings = [
      session('child', { prs: [downstream] }),
      session('parent', { prs: [upstream] }),
      session('parent', { prs: [upstream] }),
    ];
    expect(sortSessionStackSiblings(siblings, stacks)).toBe(siblings);
  });
  it('matches a legacy owner binding without source provenance', () => {
    const stacks = deriveSessionStacks([
      session('parent', { prs: [pr(3)] }),
      session('child', { prs: [downstream] }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it('counts duplicate bindings from the same owner once', () => {
    const stacks = deriveSessionStacks([
      session('child', { prs: [downstream] }),
      session('parent', {
        prs: [upstream, { ...upstream, url: `${upstream.url}/?view=1` }],
      }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it('keeps an edge when the child repeats its binding with an equivalent spelling', () => {
    const stacks = deriveSessionStacks([
      session('parent', { prs: [upstream] }),
      session('child', {
        prs: [downstream, { ...downstream, url: `${downstream.url}/?view=1` }],
      }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it('deduplicates exact declarations whose upstream URL spellings are equivalent', () => {
    const variant = {
      ...downstream,
      dependsOnPrs: [
        {
          number: 3,
          url: 'https://www.github.com/O/R/pull/3',
        },
      ],
    };
    const stacks = deriveSessionStacks([
      session('parent', { prs: [upstream] }),
      session('child', { prs: [downstream, variant] }),
    ]);
    expect(stacks.get('child')?.upstreamSessionIds).toEqual(['parent']);
  });
  it('ignores ambiguous owners and non-delivery children', () => {
    const parent = session('parent', { prs: [upstream] });
    expect(
      deriveSessionStacks([
        child,
        parent,
        session('duplicate', { prs: [upstream] }),
      ]).size,
    ).toBe(0);
    expect(
      deriveSessionStacks([
        parent,
        session('review', { prs: [{ ...downstream, role: 'review' }] }),
      ]).size,
    ).toBe(0);
  });
});

describe('deriveSessionStacks — PR branch evidence', () => {
  it.each(['review', 'verify'] as const)(
    'ignores %s bindings at either end of a PR edge',
    (role) => {
      const head = pr(1, { head: 'feature' });
      const base = pr(2, { base: 'feature' });
      for (const [up, down] of [
        [{ ...head, role }, base],
        [head, { ...base, role }],
      ] as const) {
        const target = session('b', { prs: [down] });
        const sessions = [session('a', { prs: [up] }), target];
        expect(deriveSessionStacks(sessions).size).toBe(0);
        expect(deriveStackLifecycle(sessions, target)).toBeUndefined();
      }
    },
  );

  it('stacks a PR whose base is another session PR head', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a', base: 'main' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(chainOf(stacks, 'a')).toEqual(['a', 'b']);
    expect(stacks.get('a')).toMatchObject({
      stackPosition: 1,
      stackSize: 2,
      downstreamSessionIds: ['b'],
    });
    expect(stacks.get('b')).toMatchObject({
      stackPosition: 2,
      upstreamSessionIds: ['a'],
    });
  });

  it('orders a three-link chain bottom to top regardless of page order', () => {
    const stacks = deriveSessionStacks([
      session('c', { prs: [pr(103, { head: 'feat/c', base: 'feat/b' })] }),
      session('a', { prs: [pr(101, { head: 'feat/a', base: 'main' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b', 'c']);
    expect(stacks.get('a')!.stackPosition).toBe(1);
    expect(stacks.get('b')!.stackPosition).toBe(2);
    expect(stacks.get('c')!.stackPosition).toBe(3);
    expect(stacks.get('c')!.stackSize).toBe(3);
  });

  it('does not match across repositories', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        prs: [pr(101, { head: 'feat/a', repo: 'https://github.com/o/other' })],
      }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('matches an enterprise host case-insensitively', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        prs: [pr(101, { head: 'feat/a', repo: 'https://GH.Example.com/o/r' })],
      }),
      session('b', {
        prs: [
          pr(102, {
            head: 'feat/b',
            base: 'feat/a',
            repo: 'https://gh.example.com/o/r',
          }),
        ],
      }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('matches branch evidence for uppercase PULL URL spellings', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        prs: [
          {
            ...pr(101, { head: 'feat/a' }),
            url: 'https://github.com/o/r/PULL/101',
          },
        ],
      }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('ignores a trunk base so the whole workspace does not chain', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'main', base: 'release' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'main' })] }),
      session('c', { prs: [pr(103, { head: 'feat/c', base: 'master' })] }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('ignores empty and absent refs', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: '' })] }),
      session('b', { prs: [pr(102, { base: '' })] }),
      session('c', { prs: [pr(103)] }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('never stacks a session on itself', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a', base: 'feat/a' })] }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('reads the latest bound PR that names a base', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a' })] }),
      session('b', {
        prs: [
          pr(102, { head: 'feat/b', base: 'main' }),
          pr(103, { head: 'feat/c', base: 'feat/a' }),
        ],
      }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('matches any of an upstream session PRs, not only its latest', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        prs: [pr(101, { head: 'feat/a' }), pr(104, { head: 'feat/d' })],
      }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('ignores a PR url that names no repository', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [{ number: 101, url: 'not-a-url' }] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(stacks.size).toBe(0);
  });
});

describe('deriveSessionStacks — branch evidence', () => {
  it('stacks a worktree cut from another session worktree branch', () => {
    const stacks = deriveSessionStacks([
      session('a', { worktree: { slug: 'a', path: '/w/a', branch: 'feat/a' } }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/w/b',
          branch: 'feat/b',
          baseBranch: 'feat/a',
        },
      }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('stacks a plain branch cut from another plain branch', () => {
    const stacks = deriveSessionStacks([
      session('a', { branch: { name: 'feat/a', baseBranch: 'main' } }),
      session('b', { branch: { name: 'feat/b', baseBranch: 'feat/a' } }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('stacks a worktree cut from a plain branch session', () => {
    const stacks = deriveSessionStacks([
      session('a', { branch: { name: 'feat/a', baseBranch: 'main' } }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/w/b',
          branch: 'feat/b',
          baseBranch: 'feat/a',
        },
      }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('does not chain two worktrees cut from the trunk', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        worktree: { slug: 'a', path: '/w/a', branch: 'main' },
      }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/w/b',
          branch: 'feat/b',
          baseBranch: 'main',
        },
      }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('keeps two workspaces that share a branch name apart', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        workspaceCwd: '/w1',
        branch: { name: 'feat/a', baseBranch: 'main' },
      }),
      session('b', {
        workspaceCwd: '/w2',
        branch: { name: 'feat/b', baseBranch: 'feat/a' },
      }),
    ]);

    expect(stacks.size).toBe(0);
  });

  it('ignores a detached worktree with an empty branch', () => {
    const stacks = deriveSessionStacks([
      session('a', { worktree: { slug: 'a', path: '/w/a', branch: '' } }),
      session('b', {
        worktree: { slug: 'b', path: '/w/b', branch: 'feat/b', baseBranch: '' },
      }),
    ]);

    expect(stacks.size).toBe(0);
  });
});

describe('deriveSessionStacks — explicit dependencies', () => {
  const withDeps = (
    sessionId: string,
    dependsOnSessionIds: unknown,
  ): DaemonSessionSummary =>
    ({
      ...session(sessionId),
      dependsOnSessionIds,
    }) as DaemonSessionSummary;

  it('honours an explicit upstream id', () => {
    const stacks = deriveSessionStacks([session('a'), withDeps('b', ['a'])]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('ignores an upstream that is not on the page', () => {
    expect(deriveSessionStacks([withDeps('b', ['gone'])]).size).toBe(0);
  });

  it('ignores a malformed dependency field', () => {
    expect(deriveSessionStacks([session('a'), withDeps('b', 'a')]).size).toBe(
      0,
    );
    expect(
      deriveSessionStacks([session('a'), withDeps('b', [1, null, ''])]).size,
    ).toBe(0);
    expect(deriveSessionStacks([withDeps('b', ['b'])]).size).toBe(0);
  });

  it('prefers PR evidence over an explicit label for the same pair', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a' })] }),
      {
        ...session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
        dependsOnSessionIds: ['a'],
      } as DaemonSessionSummary,
    ]);

    expect(stacks.get('b')!.upstreamSessionIds).toEqual(['a']);
  });
});

describe('deriveSessionStacks — cycle safety', () => {
  it('drops the edge that would close a PR cycle', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a', base: 'feat/b' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
    ]);

    expect(stacks.size).toBe(2);
    const chain = chainOf(stacks, 'a')!;
    expect(chain).toHaveLength(2);
    expect(new Set(chain).size).toBe(2);
    // Exactly one direction survives, so the chain still drains.
    const a = stacks.get('a')!;
    const b = stacks.get('b')!;
    expect(a.upstreamSessionIds.length + b.upstreamSessionIds.length).toBe(1);
  });

  it('drops a mutual explicit dependency', () => {
    const stacks = deriveSessionStacks([
      { ...session('a'), dependsOnSessionIds: ['b'] } as DaemonSessionSummary,
      { ...session('b'), dependsOnSessionIds: ['a'] } as DaemonSessionSummary,
    ]);

    expect(stacks.size).toBe(2);
    expect(
      stacks.get('a')!.upstreamSessionIds.length +
        stacks.get('b')!.upstreamSessionIds.length,
    ).toBe(1);
  });

  it('drops the closing edge of a three-session cycle', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a', base: 'feat/c' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
      session('c', { prs: [pr(103, { head: 'feat/c', base: 'feat/b' })] }),
    ]);

    expect(stacks.size).toBe(3);
    for (const id of ['a', 'b', 'c']) {
      expect(stacks.get(id)!.stackChain).toHaveLength(3);
    }
  });
});

describe('deriveSessionStacks — shape', () => {
  it('leaves unrelated sessions out of the map', () => {
    const stacks = deriveSessionStacks([
      session('a', { prs: [pr(101, { head: 'feat/a' })] }),
      session('b', { prs: [pr(102, { head: 'feat/b', base: 'feat/a' })] }),
      session('lonely'),
    ]);

    expect([...stacks.keys()].sort()).toEqual(['a', 'b']);
  });

  it('keeps a diamond in one topological chain', () => {
    const stacks = deriveSessionStacks([
      session('base', { prs: [pr(100, { head: 'feat/base' })] }),
      session('left', {
        prs: [pr(101, { head: 'feat/left', base: 'feat/base' })],
      }),
      session('right', {
        prs: [pr(102, { head: 'feat/right', base: 'feat/base' })],
      }),
      {
        ...session('top', {
          prs: [pr(103, { head: 'feat/top', base: 'feat/left' })],
        }),
        dependsOnSessionIds: ['right'],
      } as DaemonSessionSummary,
    ]);

    const chain = chainOf(stacks, 'top')!;
    expect(chain).toHaveLength(4);
    expect(chain[0]).toBe('base');
    expect(chain[3]).toBe('top');
    expect(chain.indexOf('left')).toBeLessThan(chain.indexOf('top'));
    expect(chain.indexOf('right')).toBeLessThan(chain.indexOf('top'));
    expect(stacks.get('top')!.upstreamSessionIds).toEqual(['left', 'right']);
  });

  it('returns an empty map for an empty page', () => {
    expect(deriveSessionStacks([]).size).toBe(0);
  });
});

describe('sortSessionStackSiblings', () => {
  const children = [
    session('c', {
      parentSessionId: 'p',
      prs: [pr(103, { head: 'feat/c', base: 'feat/b' })],
    }),
    session('plain', { parentSessionId: 'p' }),
    session('b', {
      parentSessionId: 'p',
      prs: [pr(102, { head: 'feat/b', base: 'feat/a' })],
    }),
    session('a', { parentSessionId: 'p', prs: [pr(101, { head: 'feat/a' })] }),
  ];

  it('orders stacked siblings bottom to top and keeps the rest in place', () => {
    const stacks = deriveSessionStacks(children);
    const sorted = sortSessionStackSiblings(children, stacks);

    expect(sorted.map((s) => s.sessionId)).toEqual(['a', 'plain', 'b', 'c']);
  });

  it('returns the input array itself when nothing moves', () => {
    const page = [
      session('a', { parentSessionId: 'p' }),
      session('b', { parentSessionId: 'p' }),
    ];
    const stacks = deriveSessionStacks(page);

    expect(sortSessionStackSiblings(page, stacks)).toBe(page);
  });

  it('returns the input array itself when the page is already ordered', () => {
    const page = [
      session('a', {
        parentSessionId: 'p',
        prs: [pr(101, { head: 'feat/a' })],
      }),
      session('b', {
        parentSessionId: 'p',
        prs: [pr(102, { head: 'feat/b', base: 'feat/a' })],
      }),
    ];
    const stacks = deriveSessionStacks(page);

    expect(sortSessionStackSiblings(page, stacks)).toBe(page);
  });

  it('ignores an upstream outside the sibling set', () => {
    const page = [
      session('parent', { prs: [pr(101, { head: 'feat/a' })] }),
      session('b', {
        parentSessionId: 'parent',
        prs: [pr(102, { head: 'feat/b', base: 'feat/a' })],
      }),
      session('c', {
        parentSessionId: 'parent',
        prs: [pr(103, { head: 'feat/c', base: 'feat/b' })],
      }),
    ];
    const stacks = deriveSessionStacks(page);
    const siblings = page.filter((s) => s.parentSessionId === 'parent');

    expect(sortSessionStackSiblings(siblings, stacks)).toBe(siblings);
  });

  it('ignores review-provenance PR bindings when deriving a stack', () => {
    const page = [
      session('a', {
        parentSessionId: 'p',
        prs: [pr(101, { head: 'feat/a' })],
      }),
      session('reviewer', {
        parentSessionId: 'p',
        prs: [
          {
            ...pr(102, { head: 'feat/b', base: 'feat/a' }),
            source: 'review',
          },
        ],
      }),
      session('reviewed-base', {
        parentSessionId: 'p',
        prs: [
          {
            ...pr(103, { head: 'feat/c' }),
            source: 'review',
          },
        ],
      }),
      session('d', {
        parentSessionId: 'p',
        prs: [pr(104, { head: 'feat/d', base: 'feat/c' })],
      }),
    ];

    expect(deriveSessionStacks(page).size).toBe(0);
  });

  it('rejects malformed PR suffixes when deriving a stack', () => {
    const page = [
      session('up', {
        prs: [
          {
            ...pr(101, { head: 'feat/up' }),
            url: `${REPO}/pull/101junk`,
          },
        ],
      }),
      session('down', {
        prs: [pr(102, { head: 'feat/down', base: 'feat/up' })],
      }),
    ];

    expect(deriveSessionStacks(page).size).toBe(0);
  });

  it('accepts /files and /commits PR subpaths', () => {
    const page = [
      session('up', {
        prs: [
          {
            ...pr(101, { head: 'feat/up' }),
            url: `${REPO}/pull/101/files`,
          },
        ],
      }),
      session('down', {
        prs: [
          {
            ...pr(102, { head: 'feat/down', base: 'feat/up' }),
            url: `${REPO}/pull/102/commits`,
          },
        ],
      }),
    ];

    expect(chainOf(deriveSessionStacks(page), 'up')).toEqual(['up', 'down']);
  });
});

describe('deriveSessionStacks — evidence scope and determinism', () => {
  it('links a base recorded from a remote-tracking ref to the short branch', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        worktree: { slug: 'a', path: '/wt/a', branch: 'feat/a' },
      }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/wt/b',
          branch: 'feat/b',
          baseBranch: 'origin/feat/a',
        },
      }),
    ]);

    expect(chainOf(stacks, 'b')).toEqual(['a', 'b']);
  });

  it('keeps a local branch whose name contains a slash intact', () => {
    const stacks = deriveSessionStacks([
      session('a', {
        worktree: { slug: 'a', path: '/wt/a', branch: 'lower' },
      }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/wt/b',
          branch: 'feat/b',
          baseBranch: 'feat/lower',
        },
      }),
      session('c', {
        worktree: { slug: 'c', path: '/wt/c', branch: 'feat/lower' },
      }),
    ]);

    // `feat/lower` must match the session on `feat/lower`, not the one on
    // `lower`: stripping at the first slash would rename the branch.
    expect(chainOf(stacks, 'b')).toEqual(['c', 'b']);
  });

  it('resolves contradictory explicit dependencies identically on any page order', () => {
    const a = session('a', { dependsOnSessionIds: ['b'] });
    const b = session('b', { dependsOnSessionIds: ['a'] });

    const forward = deriveSessionStacks([a, b]);
    const reversed = deriveSessionStacks([b, a]);

    // Pin the direction, not just the equality: two undefined lookups would
    // compare equal while proving nothing. The lowest downstream id wins the
    // first edge, so `a` builds on `b` and the cycle guard drops the reverse.
    expect(forward.get('a')?.upstreamSessionIds).toEqual(['b']);
    expect(forward.get('b')?.upstreamSessionIds).toEqual([]);
    expect(chainOf(forward, 'b')).toEqual(['b', 'a']);
    expect(reversed.get('a')?.upstreamSessionIds).toEqual(['b']);
    expect(reversed.get('b')?.upstreamSessionIds).toEqual([]);
    expect(chainOf(reversed, 'b')).toEqual(['b', 'a']);
  });

  it('lists several upstreams in the same order on any page order', () => {
    const a = session('a');
    const b = session('b');
    const c = session('c', { dependsOnSessionIds: ['b', 'a'] });

    expect(deriveSessionStacks([a, b, c]).get('c')?.upstreamSessionIds).toEqual(
      deriveSessionStacks([c, b, a]).get('c')?.upstreamSessionIds,
    );
    expect(deriveSessionStacks([a, b, c]).get('c')?.upstreamSessionIds).toEqual(
      ['a', 'b'],
    );
  });

  it.each([
    'main',
    'master',
    'HEAD',
    'origin/main',
    'origin/master',
    'origin/HEAD',
  ])('never chains on the trunk spelling %s', (trunk) => {
    const page = [
      session('a', {
        worktree: { slug: 'a', path: '/wt/a', branch: trunk },
      }),
      session('b', {
        worktree: {
          slug: 'b',
          path: '/wt/b',
          branch: 'feat/b',
          baseBranch: trunk,
        },
      }),
    ];

    expect(deriveSessionStacks(page).size).toBe(0);
  });

  it('keeps an explicit dependency inside one workspace', () => {
    const upstream = session('a', { workspaceCwd: '/other' });
    const downstream = session('b', {
      workspaceCwd: '/w',
      dependsOnSessionIds: ['a'],
    });

    expect(deriveSessionStacks([upstream, downstream]).size).toBe(0);
    expect(
      deriveSessionStacks([
        { ...upstream, workspaceCwd: '/w' },
        downstream,
      ]).get('b')?.upstreamSessionIds,
    ).toEqual(['a']);
  });
});

describe('sessionStackEntryLabel', () => {
  it.each(['open', undefined] as const)(
    'prefers the latest active delivery (%s) over a later merged PR',
    (state) => {
      const active = { ...pr(101), state };
      const member = session('a', {
        prs: [
          { ...pr(100), state: 'open' },
          active,
          { ...pr(102), state: 'merged' },
        ],
      });
      expect(selectStackMemberDeliveryPr(member.prs)).toBe(active);
      expect(sessionStackEntryLabel(member, 'Untitled')).toBe('#101');
    },
  );

  it('falls back to the latest terminal delivery when none are active', () => {
    const closed = { ...pr(102), state: 'closed' as const };
    const member = session('a', {
      prs: [{ ...pr(101), state: 'merged' }, closed],
    });
    expect(selectStackMemberDeliveryPr(member.prs)).toBe(closed);
    expect(sessionStackEntryLabel(member, 'Untitled')).toBe('#102');
  });

  it('keeps the latest snapshot per URL before preferring active deliveries', () => {
    const merged = { ...pr(601), state: 'merged' as const };
    const stale = { ...merged, url: `${merged.url}/`, state: 'open' as const };
    const other = pr(601, { repo: 'https://github.com/other/repo' });
    expect(selectStackMemberDeliveryPr([stale, merged])).toBe(merged);
    expect(selectStackMemberDeliveryPr([other, stale, merged])).toBe(other);
    const mismatched = { ...merged, number: 602 };
    expect(selectStackMemberDeliveryPr([stale, mismatched])).toBe(stale);
  });

  it.each(['/checks', '/files', '/commits', '.patch', '.diff'])(
    'ranks only the latest delivery across the %s and base URLs',
    (suffix) => {
      const base = pr(601);
      const alias = { ...base, url: base.url + suffix };
      for (const [older, newer] of [
        [base, alias],
        [alias, base],
      ] as const) {
        const merged = { ...newer, state: 'merged' as const };
        const stale = { ...older, state: 'open' as const };
        expect(selectStackMemberDeliveryPr([stale, merged])).toBe(merged);
        const other = pr(601, { repo: 'https://enterprise.example/o/r' });
        expect(selectStackMemberDeliveryPr([other, stale, merged])).toBe(other);
      }
    },
  );

  it.each([
    { role: 'verify' },
    { role: 'review' },
    { source: 'review' },
  ] as const)(
    'keeps a delivery when a later binding for the same PR is %o',
    (binding) => {
      const delivery = pr(602);
      const other = { ...delivery, ...binding };
      expect(selectStackMemberDeliveryPr([delivery, other])).toBe(delivery);
      expect(selectStackMemberDeliveryPr([other, delivery])).toBe(delivery);
    },
  );

  it('labels the supplied delivery instead of selecting again', () => {
    const selected = pr(101);
    const member = session('a', { prs: [selected, pr(102)] });
    expect(sessionStackEntryLabel(member, 'Untitled', selected)).toBe('#101');
  });

  it('names the latest delivered PR, skipping reviewed and verified bindings', () => {
    const member = session('a', {
      prs: [
        pr(101, { head: 'feat/a' }),
        { ...pr(999, { head: 'feat/other' }), source: 'review' },
        { ...pr(998, { head: 'feat/verify' }), role: 'verify' },
        { ...pr(997, { head: 'feat/review' }), role: 'review' },
      ],
    });

    expect(sessionStackEntryLabel(member, 'Untitled')).toBe('#101');
  });

  it('falls back to the name when every binding is a reviewed or verified PR', () => {
    const member = session('a', {
      displayName: 'Payment retry',
      prs: [
        { ...pr(999, { head: 'feat/other' }), source: 'review' },
        { ...pr(998, { head: 'feat/verify' }), role: 'verify' },
        { ...pr(997, { head: 'feat/review' }), role: 'review' },
      ],
    });

    expect(sessionStackEntryLabel(member, 'Untitled')).toBe('Payment retry');
  });

  it('falls back to the name when the session holds no PR', () => {
    expect(sessionStackEntryLabel(session('a'), 'Untitled')).toBe('a');
  });

  it('attaches the exact same delivery PR to stack details entries and skips review/verify bindings', () => {
    const mergedOld = {
      ...pr(100, { head: 'feat/old' }),
      state: 'merged' as const,
    };
    const openCurrent = {
      ...pr(101, { head: 'feat/a' }),
      state: 'open' as const,
    };
    const reviewOnly = {
      ...pr(999, { head: 'feat/other' }),
      source: 'review' as const,
      state: 'closed' as const,
    };
    const base = session('a', { prs: [mergedOld, openCurrent, reviewOnly] });
    const child = session('b', {
      displayName: 'Follow-up',
      prs: [{ ...pr(102, { head: 'feat/b', base: 'feat/a' }), state: 'open' }],
    });
    const reviewOnlyChild = session('c', {
      displayName: 'Review follow-up',
      dependsOnSessionIds: ['b'],
      prs: [reviewOnly],
    });
    const stacks = deriveSessionStacks([base, child, reviewOnlyChild]);
    const details = buildSessionStackDetails({
      stack: stacks.get('b'),
      session: child,
      workspaceCwd: '/w',
      untitledLabel: 'Untitled',
      readOnly: false,
      canOpenWorkspace: () => true,
      onOpenSession: () => undefined,
    });

    expect(selectStackMemberDeliveryPr(base.prs)).toBe(openCurrent);
    expect(selectStackMemberDeliveryPr(reviewOnlyChild.prs)).toBeUndefined();
    expect(details?.entries[0]?.label).toBe('#101');
    expect(details?.entries[0]?.pr).toBe(openCurrent);
    expect(details?.entries[1]?.label).toBe('#102');
    expect(details?.entries[1]?.pr).toBe(child.prs![0]);
    expect(details?.entries[2]?.label).toBe('Review follow-up');
    expect(details?.entries[2]?.pr).toBeUndefined();
  });
});
