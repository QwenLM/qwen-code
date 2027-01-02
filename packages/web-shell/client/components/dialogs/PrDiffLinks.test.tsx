// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  DaemonGitHubPrDecision,
  DaemonGitHubPullRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { GitHubPrDetailViewContent } from './GitHubPrDetailViewContent';
import { PrDiffLinks } from './PrDiffLinks';

const repo = 'https://git.example.org:8443/o/r';
const base = 'a'.repeat(40);
const head = 'b'.repeat(40);
const pr: DaemonGitHubPullRequest = {
  number: 2,
  url: `${repo}/pull/2/files?foo=1`,
  title: 'Upper',
  author: 'a',
  headRefName: 'upper',
  baseRefName: 'lower',
  headSha: head,
  state: 'open',
  checks: 'none',
  reviewDecision: null,
  updatedAt: 1,
};
const lower = {
  number: 1,
  url: `${repo}/pull/1`,
  state: 'open',
  source: 'create',
  headRefName: 'lower',
  baseRefName: 'main',
  activity: { observedAt: '2026-12-29T00:00:00Z', headSha: base },
} as const;
const up: DaemonSessionSummary = {
  sessionId: 'a',
  workspaceCwd: '/repo',
  prs: [lower],
};
const down: DaemonSessionSummary = {
  sessionId: 'b',
  workspaceCwd: '/repo',
  prs: [
    {
      ...lower,
      number: 2,
      url: `${repo}/pull/2`,
      headRefName: 'upper',
      baseRefName: 'lower',
      activity: { ...lower.activity, headSha: head },
    },
  ],
};

function detail(
  stackSessions = [up, down],
  selected = pr,
  readOnly = false,
  listedPrs: DaemonGitHubPullRequest[] = [],
  repo?: string,
) {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    <I18nProvider language="en">
      <GitHubPrDetailViewContent
        pr={selected}
        workspaceCwd="/repo"
        repo={repo}
        now={2}
        onBack={() => {}}
        stackSessions={stackSessions}
        listedPrs={listedPrs}
        readOnly={readOnly}
        decisionSupported={false}
        listFiles={async () => {
          throw new Error('unexpected request');
        }}
      />
    </I18nProvider>,
  );
  return root.querySelector('[data-testid="pr-detail-diffs"]');
}

describe('PR layer diff', () => {
  it('keeps full, snapshot and live links distinct and host scoped', () => {
    const view = detail()!;
    expect(view.textContent).toContain('Upstream vs. downstream #1 → #2');
    expect(view.textContent).toContain('merge base');
    expect(view.textContent).toContain('may include other changes');
    expect(view.textContent).not.toMatch(/current layer|rebase/i);
    expect(view.textContent).not.toContain('stale');
    const links = Array.from(view.querySelectorAll('a'));
    expect(links.map((a) => a.href)).toEqual([
      `${repo}/pull/2/files`,
      `${repo}/compare/${base}...${head}`,
      `${repo}/compare/refs/pull/1/head...refs/pull/2/head`,
    ]);
    expect(
      links.every(
        (a) => a.rel === 'noopener noreferrer' && a.target === '_blank',
      ),
    ).toBe(true);
  });
  it.each(['\ufefflower', '\u00a0lower', '\u3164lower'])(
    'does not match a branch with an unsafe leading char: %j',
    (headRefName) => {
      const poisonedUp: DaemonSessionSummary = {
        ...up,
        prs: [{ ...lower, headRefName }],
      };
      const view = detail([poisonedUp, down], pr);
      expect(view?.textContent ?? '').not.toContain('Upstream vs. downstream');
    },
  );
  const ref = { number: 1, url: `${repo}/pull/1` };
  const delivery = { ...down.prs![0]!, dependsOnPrs: [ref] };
  const selectedMain = { ...pr, baseRefName: 'main' };
  const mainDelivery = { ...delivery, baseRefName: 'main' };
  const other = {
    ...lower,
    number: 3,
    url: `${repo}/pull/3`,
    activity: { ...lower.activity, headSha: 'c'.repeat(40) },
  };

  it('selects the named main-to-main pair even within one multi-PR session', () => {
    const parent = {
      ...lower,
      source: 'worktree' as const,
      url: `${repo}/pull/1/?view=1`,
    };
    for (const sessions of [
      [{ ...down, prs: [mainDelivery, parent, other], baseCommit: head }],
      [
        { ...up, prs: [parent, other] },
        { ...down, prs: [mainDelivery, other] },
      ],
    ]) {
      const view = detail(sessions, selectedMain)!;
      expect(view.textContent).toContain('#1 → #2');
      expect(view.textContent).toContain('merge base');
      expect(view.textContent).toContain('may include other changes');
      expect(view.textContent).not.toMatch(/stale|rebase/i);
      expect(view.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
      expect(
        view.querySelector('a[href$="refs/pull/1/head...refs/pull/2/head"]'),
      ).toBeTruthy();
    }
  });

  it('keeps an exact pinned snapshot distinct from newer or invalid list evidence', () => {
    const sessions = [up, { ...down, prs: [mainDelivery] }];
    const changed = { ...selectedMain, headSha: 'd'.repeat(40) };
    const view = detail(sessions, selectedMain, false, [changed]);
    expect(view?.textContent).toContain('may be stale');
    expect(view?.textContent).toContain('merge base');
    expect(view?.textContent).not.toMatch(/rebase/i);
    expect(view?.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
    for (const listed of [
      { ...changed, state: 'closed' as const },
      { ...changed, baseRefName: 'other' },
    ]) {
      expect(
        detail(sessions, selectedMain, false, [listed])?.querySelectorAll('a'),
      ).toHaveLength(1);
    }
  });

  it('does not revive a cleared dependency from matching branches', () => {
    const dependsOnPrsUpdatedAt = '2026-12-29T00:00:00.000Z';
    const bound = { ...delivery, dependsOnPrsUpdatedAt };
    expect(
      detail([up, { ...down, prs: [bound] }])?.querySelectorAll('a'),
    ).toHaveLength(3);
    for (const invalid of [
      { ...bound, dependsOnPrs: undefined },
      { ...bound, dependsOnPrsUpdatedAt: 'not-a-date' },
    ]) {
      const view = detail([up, { ...down, prs: [invalid] }]);
      expect(view?.querySelectorAll('a')).toHaveLength(1);
      expect(view?.querySelector('a')?.href).toBe(`${repo}/pull/2/files`);
      expect(view?.textContent).not.toContain('Not enough evidence');
    }
  });

  it('ignores a mismatched live decision without hiding the full diff', () => {
    const staleDecision = {
      ...pr,
      number: 99,
      url: `${repo}/pull/99`,
      headSha: 'd'.repeat(40),
    } as DaemonGitHubPrDecision;
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={pr}
          workspaceCwd="/repo"
          sessions={[up, down]}
          decision={staleDecision}
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(3);
    expect(root.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
    expect(root.querySelector('a[href*="/files"]')?.getAttribute('href')).toBe(
      `${repo}/pull/2/files`,
    );
  });

  it('uses a matching live decision identity when the fallback PR has no URL', () => {
    const fallback = { ...pr, url: '' };
    const decision = {
      ...pr,
      url: `${repo}/pull/2`,
      state: 'open',
    } as DaemonGitHubPrDecision;
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={fallback}
          workspaceCwd="/repo"
          sessions={[up, down]}
          decision={decision}
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(3);
    expect(root.querySelector('a[href*="/files"]')?.getAttribute('href')).toBe(
      `${repo}/pull/2/files`,
    );
    expect(root.textContent).toContain('#1 → #2');
  });

  it('keeps branch fields when a matching decision omits optional refs', () => {
    const decision = {
      ...pr,
      url: `${repo}/pull/2`,
      headRefName: undefined,
      baseRefName: undefined,
    } as unknown as DaemonGitHubPrDecision;
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={pr}
          workspaceCwd="/repo"
          sessions={[up, down]}
          decision={decision}
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(3);
    expect(root.textContent).toContain('#1 → #2');
  });

  it('treats legacy bindings without state as active', () => {
    const stripState = (
      session: DaemonSessionSummary,
    ): DaemonSessionSummary => ({
      ...session,
      prs: session.prs?.map(({ state: _state, ...bound }) => bound),
    });
    expect(
      detail([stripState(up), stripState(down)])?.querySelectorAll('a'),
    ).toHaveLength(3);
  });

  it('does not warn on a non-default base or terminal PR without a layer', () => {
    const nonDefault = { ...pr, baseRefName: 'develop' };
    const view = detail([up, down], nonDefault);
    expect(view?.querySelectorAll('a')).toHaveLength(1);
    expect(view?.textContent).not.toContain('Not enough evidence');
    for (const state of ['merged', 'closed'] as const) {
      const terminal = detail([up, down], { ...pr, state });
      expect(terminal?.querySelectorAll('a')).toHaveLength(1);
      expect(terminal?.textContent).not.toContain('Not enough evidence');
    }
  });

  it('matches legacy stored binding URL spellings by canonical PR identity', () => {
    for (const upstreamUrl of [
      'http://git.example.org:8443/o/r/pull/1',
      `${repo}/pull/1/files`,
      `${repo}/pull/1/commits`,
      `${repo}/pull/1/checks`,
      `${repo}/pull/1/`,
    ]) {
      const legacyUp: DaemonSessionSummary = {
        ...up,
        prs: [{ ...lower, url: upstreamUrl }],
      };
      const view = detail([legacyUp, down]);
      expect(view?.querySelectorAll('a')).toHaveLength(3);
      expect(view?.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
      expect(
        detail([legacyUp, { ...down, prs: [delivery] }])?.querySelectorAll('a'),
      ).toHaveLength(3);
    }
    for (const upstreamUrl of [`${repo}/pull/1.diff`, `${repo}/pull/1.patch`]) {
      const legacyUp: DaemonSessionSummary = {
        ...up,
        prs: [{ ...lower, url: upstreamUrl }],
      };
      expect(
        detail([legacyUp, { ...down, prs: [delivery] }])?.querySelectorAll('a'),
      ).toHaveLength(3);
    }
    const legacyTarget: DaemonSessionSummary = {
      ...down,
      prs: [{ ...down.prs![0]!, url: `${repo}/pull/2/files` }],
    };
    expect(detail([up, legacyTarget])?.querySelectorAll('a')).toHaveLength(3);

    const gh = 'https://github.com/o/r';
    const ghLower = { ...lower, number: 1, url: `${gh}/pull/1` };
    const wwwUp: DaemonSessionSummary = {
      ...up,
      prs: [{ ...ghLower, url: 'https://www.github.com/o/r/pull/1' }],
    };
    const wwwDown: DaemonSessionSummary = {
      ...down,
      prs: [
        {
          ...ghLower,
          number: 2,
          url: `${gh}/pull/2`,
          headRefName: 'upper',
          baseRefName: 'lower',
          activity: { ...ghLower.activity, headSha: head },
        },
      ],
    };
    const wwwSelected = {
      ...pr,
      number: 2,
      url: 'https://www.github.com/o/r/pull/2',
      headRefName: 'upper',
      baseRefName: 'lower',
      headSha: head,
    };
    expect(
      detail([wwwUp, wwwDown], wwwSelected)?.querySelectorAll('a'),
    ).toHaveLength(3);
  });

  it('normalizes branch whitespace and skips empty creation base fields', () => {
    const spacedUp: DaemonSessionSummary = {
      ...up,
      prs: [{ ...lower, headRefName: ' lower ' }],
    };
    expect(detail([spacedUp, down])?.querySelectorAll('a')).toHaveLength(3);
    const target = {
      ...down,
      worktree: {
        slug: 'b',
        path: '/tmp/b',
        branch: 'upper',
        baseBranch: 'lower',
        baseCommit: '',
      },
      branch: {
        name: ' upper ',
        baseBranch: ' lower ',
        baseCommit: 'c'.repeat(40),
      },
    } as DaemonSessionSummary;
    expect(detail([up, target])?.textContent).toContain('may be stale');
  });

  it('ignores terminal same-head siblings and judges staleness from the selected open upstream', () => {
    const oldParent = {
      ...lower,
      number: 40,
      url: `${repo}/pull/40`,
      state: 'merged' as const,
      activity: { ...lower.activity, headSha: 'c'.repeat(40) },
    };
    const openParent = {
      ...oldParent,
      number: 41,
      url: `${repo}/pull/41`,
      state: 'open' as const,
      activity: { ...oldParent.activity, headSha: base },
    };
    const target = {
      ...down,
      baseCommit: 'c'.repeat(40),
      prs: [
        {
          ...down.prs![0]!,
          number: 12,
          url: `${repo}/pull/12`,
        },
      ],
    };
    const selected = {
      ...pr,
      number: 12,
      url: `${repo}/pull/12`,
      baseRefName: 'lower',
      headRefName: 'upper',
    };
    for (const upstreams of [
      [oldParent, openParent],
      [openParent, oldParent],
    ]) {
      const view = detail([{ ...up, prs: upstreams }, target], selected);
      expect(view?.textContent).toContain('#41 → #12');
      expect(view?.textContent).toContain('may be stale');
      expect(view?.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
      expect(view?.querySelectorAll('a')).toHaveLength(3);
    }
  });

  it('rejects a cycle reachable from the selected PR upstream chain', () => {
    const first = {
      ...lower,
      number: 1,
      url: `${repo}/pull/1`,
      headRefName: 'h1',
      baseRefName: 'main',
      dependsOnPrs: [{ number: 2, url: `${repo}/pull/2` }],
    };
    const second = {
      ...first,
      number: 2,
      url: `${repo}/pull/2`,
      headRefName: 'h2',
      dependsOnPrs: [{ number: 1, url: `${repo}/pull/1` }],
    };
    const selectedRing = {
      ...first,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      dependsOnPrs: [{ number: 1, url: `${repo}/pull/1` }],
    };
    const sessions: DaemonSessionSummary[] = [
      {
        sessionId: 'ring',
        workspaceCwd: '/repo',
        prs: [first, second, selectedRing],
      },
    ];
    const selected = {
      ...pr,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      baseRefName: 'main',
    };
    expect(detail(sessions, selected)?.querySelectorAll('a')).toHaveLength(1);
  });

  it('rejects malformed deeper dependency refs without throwing', () => {
    const first = {
      ...lower,
      number: 1,
      url: `${repo}/pull/1`,
      headRefName: 'h1',
      baseRefName: 'main',
      dependsOnPrs: [{} as never],
    };
    const second = {
      ...first,
      number: 2,
      url: `${repo}/pull/2`,
      headRefName: 'h2',
      dependsOnPrs: [{ number: 1, url: `${repo}/pull/1` }],
    };
    const third = {
      ...first,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      dependsOnPrs: [{ number: 2, url: `${repo}/pull/2` }],
    };
    const sessions: DaemonSessionSummary[] = [
      { sessionId: 's', workspaceCwd: '/repo', prs: [first, second, third] },
    ];
    const selected = {
      ...pr,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      baseRefName: 'main',
    };
    expect(detail(sessions, selected)?.querySelectorAll('a')).toHaveLength(1);
  });

  it('canonicalizes legacy refs while walking exact dependency cycles', () => {
    const first = {
      ...lower,
      number: 1,
      url: `${repo}/pull/1`,
      headRefName: 'h1',
      baseRefName: 'main',
      dependsOnPrs: [
        { number: 2, url: 'http://git.example.org:8443/o/r/pull/2' },
      ],
    };
    const second = {
      ...first,
      number: 2,
      url: `${repo}/pull/2`,
      headRefName: 'h2',
      dependsOnPrs: [{ number: 1, url: `${repo}/pull/1` }],
    };
    const third = {
      ...first,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      dependsOnPrs: [{ number: 2, url: `${repo}/pull/2` }],
    };
    const sessions: DaemonSessionSummary[] = [
      { sessionId: 's', workspaceCwd: '/repo', prs: [first, second, third] },
    ];
    const selected = {
      ...pr,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'h3',
      baseRefName: 'main',
    };
    expect(detail(sessions, selected)?.querySelectorAll('a')).toHaveLength(1);
  });

  it('rejects a longer dependency cycle in the exact graph', () => {
    const ring = [1, 2, 3].map((number) => ({
      ...lower,
      number,
      url: `${repo}/pull/${number}`,
      headRefName: `head-${number}`,
      baseRefName: 'main',
      activity: { ...lower.activity, headSha: String(number).repeat(40) },
      dependsOnPrs: [
        {
          number: number === 3 ? 1 : number + 1,
          url: `${repo}/pull/${number === 3 ? 1 : number + 1}`,
        },
      ],
    }));
    const sessions: DaemonSessionSummary[] = [
      { sessionId: 'ring', workspaceCwd: '/repo', prs: ring },
    ];
    const selected = {
      ...pr,
      number: 1,
      url: `${repo}/pull/1`,
      headRefName: 'head-1',
      baseRefName: 'main',
    };
    expect(detail(sessions, selected)?.querySelectorAll('a')).toHaveLength(1);
  });

  it('never falls back to branch inference for an invalid exact binding', () => {
    for (const dependsOnPrs of [
      [],
      [ref, ref],
      [{ ...ref, number: 9 }],
      [{ ...ref, url: `${ref.url}?x=1` }],
      [{ number: 2, url: delivery.url }],
      [{ number: 9, url: `${repo}/pull/9` }],
      [{ number: 1, url: 'https://github.com/o/r/pull/1' }],
    ]) {
      expect(
        detail([
          up,
          { ...down, prs: [{ ...delivery, dependsOnPrs }] },
        ])?.querySelectorAll('a'),
      ).toHaveLength(1);
    }
  });

  it.each(['review', 'verify'] as const)(
    'excludes %s roles on both ends, even without a source',
    (role) => {
      for (const source of [undefined, 'create'] as const) {
        const ignored = { ...lower, role, source };
        for (const child of [delivery, down.prs![0]!]) {
          expect(
            detail([
              { ...up, prs: [ignored] },
              { ...down, prs: [child] },
            ])?.querySelectorAll('a'),
          ).toHaveLength(1);
          expect(
            detail([
              up,
              { ...down, prs: [{ ...child, role, source }] },
            ])?.querySelectorAll('a'),
          ).toHaveLength(1);
        }
        expect(
          detail(
            [
              up,
              { ...up, sessionId: 'observer', prs: [ignored] },
              { ...down, prs: [mainDelivery] },
            ],
            selectedMain,
          )?.querySelectorAll('a'),
        ).toHaveLength(3);
      }
    },
  );

  it('rejects missing, terminal, cyclic or ambiguous deliveries and cleared dependencies', () => {
    const target = { ...down, prs: [mainDelivery] };
    for (const sessions of [
      [up, { ...target, prs: [{ ...mainDelivery, dependsOnPrs: undefined }] }],
      [{ ...up, workspaceCwd: '/else' }, target],
      [{ ...up, prs: [{ ...lower, state: 'merged' as const }] }, target],
      [
        {
          ...up,
          prs: [{ ...lower, dependsOnPrs: [{ number: 2, url: delivery.url }] }],
        },
        target,
      ],
      [up, { ...up, sessionId: 'extra' }, target],
      [up, target, { ...target, sessionId: 'extra' }],
    ])
      expect(
        detail(sessions, selectedMain)?.querySelectorAll('a'),
      ).toHaveLength(1);
  });

  it('compares a confirmed worktree layer even when both PRs target main', () => {
    const target = {
      ...down,
      branch: { name: 'upper', baseBranch: 'lower' },
      prs: [{ ...down.prs![0]!, baseRefName: 'main' }],
    };
    const parent = { ...up, branch: { name: 'lower' } };
    const selected = { ...pr, baseRefName: 'main' };
    expect(
      detail([parent, target], selected)?.querySelectorAll('a'),
    ).toHaveLength(3);
    expect(
      detail(
        [
          parent,
          {
            ...target,
            worktree: {
              slug: 'b',
              path: '/tmp/b',
              branch: '',
              baseBranch: '',
              baseCommit: '',
            },
          },
        ],
        selected,
      )?.querySelectorAll('a'),
    ).toHaveLength(3);
    expect(
      detail(
        [parent, { ...target, branch: { name: 'other', baseBranch: 'lower' } }],
        selected,
      )?.querySelectorAll('a'),
    ).toHaveLength(1);
    expect(
      detail(
        [parent, { ...target, branch: undefined, dependsOnSessionIds: ['a'] }],
        selected,
      )?.querySelectorAll('a'),
    ).toHaveLength(1);
  });

  it('resolves the selected legacy PR despite sibling PR metadata', () => {
    const selected = down.prs![0]!;
    const sibling = {
      ...lower,
      number: 3,
      url: `${repo}/pull/3`,
      headRefName: 'side',
      baseRefName: 'main',
      source: 'create' as const,
    };
    for (const extra of [
      {},
      { dependsOnPrsUpdatedAt: '2026-12-29T00:00:00Z' },
      { dependsOnPrs: [ref] },
    ]) {
      for (const prs of [
        [selected, { ...sibling, ...extra }],
        [{ ...sibling, ...extra }, selected],
      ]) {
        const view = detail([up, { ...down, prs }]);
        expect(view?.querySelectorAll('a')).toHaveLength(3);
        expect(
          view?.querySelector('a[href$="refs/pull/1/head...refs/pull/2/head"]'),
        ).toBeTruthy();
      }
    }
  });

  it('does not treat a trunk upstream head as legacy layer evidence', () => {
    const forkUp = {
      ...up,
      prs: [{ ...lower, headRefName: 'main', baseRefName: 'develop' }],
    };
    const target = {
      ...down,
      dependsOnSessionIds: ['a'],
      prs: [{ ...down.prs![0]!, baseRefName: 'main' }],
    };
    expect(
      detail([forkUp, target], {
        ...pr,
        baseRefName: 'main',
      })?.querySelectorAll('a'),
    ).toHaveLength(1);
  });

  it('marks an exact separate-session creation-base conflict as possibly stale', () => {
    const target = {
      ...down,
      baseCommit: 'c'.repeat(40),
      prs: [delivery],
    };
    const view = detail([up, target]);
    expect(view?.textContent).toContain('may be stale');
    expect(view?.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();

    const duplicated = detail([up, { ...target, prs: [delivery, delivery] }]);
    expect(duplicated?.textContent).toContain('may be stale');
    expect(
      duplicated?.querySelector(`a[href$="${base}...${head}"]`),
    ).toBeTruthy();
  });

  it('does not show a stale warning when there is no pinned comparison', () => {
    const target = {
      ...down,
      baseCommit: 'c'.repeat(40),
      prs: [
        {
          ...delivery,
          activity: { observedAt: '2026-12-29T00:00:00Z' },
        },
      ],
    };
    const view = detail([up, target]);
    expect(view?.textContent).toContain('Not enough evidence');
    expect(view?.textContent).not.toContain('may be stale');
    expect(view?.querySelectorAll('a')).toHaveLength(2);
  });

  it('marks a conflicting live head or creation base without repinning', () => {
    for (const view of [
      detail([up, { ...down, baseCommit: head }]),
      detail([up, down], { ...pr, headSha: 'c'.repeat(40) }),
    ]) {
      expect(view?.textContent).toContain('may be stale');
      expect(view?.textContent).toContain('may include other changes');
      expect(view?.textContent).not.toMatch(/rebase/i);
      expect(view?.querySelector(`a[href$="${base}...${head}"]`)).toBeTruthy();
    }
  });
  it('checks listed upstream changes without trusting a foreign same-number PR', () => {
    const listed = { ...pr, ...lower, headSha: 'd'.repeat(40) };
    expect(detail([up, down], pr, false, [pr, listed])?.textContent).toContain(
      'may be stale',
    );
    expect(
      detail([up, down], pr, false, [
        pr,
        { ...listed, url: 'https://github.com/o/r/pull/1' },
      ])?.textContent,
    ).not.toContain('stale');
    expect(
      detail([up, down], pr, false, [
        pr,
        { ...listed, state: 'closed' },
      ])?.querySelectorAll('a'),
    ).toHaveLength(1);
  });
  it('only follows latest heads when a SHA is abbreviated', () => {
    const view = detail([
      {
        ...up,
        prs: [
          { ...lower, activity: { ...lower.activity, headSha: 'abcdef1' } },
        ],
      },
      down,
    ]);
    expect(view?.textContent).toContain('Not enough evidence');
    expect(view?.textContent).toContain('may include other changes');
    expect(view?.querySelectorAll('a')).toHaveLength(2);
    expect(view?.querySelector('a[href*="refs/pull/"]')).toBeTruthy();
  });
  it('rejects ambiguous, review, terminal, foreign and retargeted edges', () => {
    const cases: DaemonSessionSummary[][] = [
      [up, { ...up, sessionId: 'c' }, down],
      [{ ...up, workspaceCwd: '/else' }, down],
      ...[
        { source: 'review' as const },
        { state: 'merged' as const },
        { url: 'https://github.com/o/r/pull/1' },
        { number: 99 },
      ].map((change) => [{ ...up, prs: [{ ...lower, ...change }] }, down]),
    ];
    for (const sessions of cases)
      expect(detail(sessions)?.querySelectorAll('a')).toHaveLength(1);
    expect(
      detail([up, down], { ...pr, baseRefName: 'other' })?.querySelectorAll(
        'a',
      ),
    ).toHaveLength(1);
  });
  it('marks stale when only the files listing observes a newer head', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={pr}
          workspaceCwd="/repo"
          sessions={[up, down]}
          filesHead={'e'.repeat(40)}
        />
      </I18nProvider>,
    );
    expect(root.textContent).toContain('may be stale');
  });

  it.each([
    [
      [
        {
          ...pr,
          number: 9,
          url: `${repo}/pull/9`,
        },
      ],
    ],
    [[]],
  ])(
    'suppresses comparison when a complete listed catalog omits the selected PR',
    (listedPrs) => {
      const root = document.createElement('div');
      root.innerHTML = renderToStaticMarkup(
        <I18nProvider language="en">
          <PrDiffLinks
            pr={pr}
            workspaceCwd="/repo"
            sessions={[up, down]}
            listedPrs={listedPrs}
            listedPrsComplete
          />
        </I18nProvider>,
      );
      expect(root.querySelectorAll('a')).toHaveLength(1);
    },
  );

  it('keeps compare for a cross-repo target when the workspace catalog is empty', () => {
    const other = 'https://github.com/other/repo';
    const otherUp = {
      ...up,
      prs: [{ ...lower, number: 1, url: `${other}/pull/1` }],
    };
    const otherDown = {
      ...down,
      prs: [
        {
          ...lower,
          number: 2,
          url: `${other}/pull/2`,
          headRefName: 'upper',
          baseRefName: 'lower',
          activity: { ...lower.activity, headSha: head },
        },
      ],
    };
    const selected = {
      ...pr,
      number: 2,
      url: `${other}/pull/2`,
      headRefName: 'upper',
      baseRefName: 'lower',
      headSha: head,
    };
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={selected}
          repo="github.com/other/repo"
          workspaceCwd="/repo"
          sessions={[otherUp, otherDown]}
          listedPrs={[]}
          listedPrsComplete
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(3);
  });

  it('deduplicates identical active bindings but keeps conflicting snapshots ambiguous', () => {
    const duplicateUp = { ...up, prs: [up.prs![0]!, up.prs![0]!] };
    expect(detail([duplicateUp, down])?.querySelectorAll('a')).toHaveLength(3);
    const duplicateDown = { ...down, prs: [down.prs![0]!, down.prs![0]!] };
    expect(detail([up, duplicateDown])?.querySelectorAll('a')).toHaveLength(3);
    const conflictingUp = {
      ...up,
      prs: [up.prs![0]!, { ...up.prs![0]!, headRefName: 'other' }],
    };
    expect(detail([conflictingUp, down])?.querySelectorAll('a')).toHaveLength(
      1,
    );
  });

  it('treats duplicate target bindings with different declarations as conflicting', () => {
    const cleared = {
      ...down.prs![0]!,
      dependsOnPrsUpdatedAt: '2026-12-29T00:00:00Z',
    };
    for (const prs of [
      [delivery, cleared],
      [cleared, delivery],
    ]) {
      expect(
        detail([up, { ...down, prs }])?.querySelectorAll('a'),
      ).toHaveLength(1);
    }
    const alias = { ...delivery, url: `${repo}/pull/2/files` };
    for (const prs of [
      [delivery, alias],
      [alias, delivery],
    ]) {
      expect(
        detail([up, { ...down, prs }])?.querySelectorAll('a'),
      ).toHaveLength(3);
    }
  });

  it('does not treat a complete foreign-repo catalog as missing evidence', () => {
    const foreignListed = [
      {
        ...pr,
        number: 9,
        url: 'https://github.com/other/repo/pull/9',
      },
    ];
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={pr}
          workspaceCwd="/repo"
          sessions={[up, down]}
          listedPrs={foreignListed}
          listedPrsComplete
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(3);
  });

  it('suppresses comparison when the listed PR catalog is incomplete', () => {
    const root = document.createElement('div');
    root.innerHTML = renderToStaticMarkup(
      <I18nProvider language="en">
        <PrDiffLinks
          pr={pr}
          workspaceCwd="/repo"
          sessions={[up, down]}
          listedPrs={[]}
          listedPrsComplete={false}
        />
      </I18nProvider>,
    );
    expect(root.querySelectorAll('a')).toHaveLength(1);
  });

  it('rejects malformed branch metadata without throwing', () => {
    const malformedUp = {
      ...up,
      prs: up.prs!.map((bound) => ({
        ...bound,
        headRefName: 42 as never,
      })),
    };
    const exactView = () =>
      detail([malformedUp, { ...down, prs: [delivery] }])?.querySelectorAll(
        'a',
      );
    expect(exactView).not.toThrow();
    expect(exactView()).toHaveLength(1);
    expect(detail([malformedUp, down])?.querySelectorAll('a')).toHaveLength(1);

    const malformedDown = {
      ...down,
      prs: [{ ...delivery, baseRefName: {} as never }],
    };
    expect(() =>
      detail([up, malformedDown])?.querySelectorAll('a'),
    ).not.toThrow();
    expect(detail([up, malformedDown])?.querySelectorAll('a')).toHaveLength(1);

    for (const malformedPrs of [
      [null as never],
      [{} as never],
      [[] as never],
      {} as never,
    ]) {
      const badDown = { ...down, prs: malformedPrs };
      expect(() => detail([up, badDown])).not.toThrow();
      expect(detail([up, badDown])?.querySelectorAll('a')).toHaveLength(1);
    }
    expect(
      detail([up, null as never, down])?.querySelectorAll('a'),
    ).toHaveLength(3);
  });

  it('accepts an uppercase HTTPS scheme on the selected PR URL', () => {
    const upperPr = {
      ...pr,
      url: pr.url.replace('https://', 'HTTPS://'),
    };
    expect(detail([up, down], upperPr)?.querySelectorAll('a')).toHaveLength(3);
  });

  it('accepts a www.github.com repo selector without hiding the full diff', () => {
    for (const selectedUrl of [
      'https://github.com/o/r/pull/2',
      'https://www.github.com/o/r/pull/2',
    ]) {
      const view = detail(
        [],
        { ...pr, url: selectedUrl },
        false,
        [],
        'www.github.com/o/r',
      );
      expect(view?.querySelectorAll('a')).toHaveLength(1);
      expect(view?.querySelector('a')?.getAttribute('href')).toBe(
        'https://github.com/o/r/pull/2/files',
      );
    }
  });

  it('keeps comparisons for draft PRs and draft bindings', () => {
    const draftUp = {
      ...up,
      prs: up.prs!.map((bound) => ({ ...bound, state: 'draft' as const })),
    };
    const draftDown = {
      ...down,
      prs: down.prs!.map((bound) => ({ ...bound, state: 'draft' as const })),
    };
    const view = detail([draftUp, draftDown], { ...pr, state: 'draft' });
    expect(view?.querySelectorAll('a')).toHaveLength(3);
    expect(
      detail(
        [draftUp, { ...down, prs: [{ ...delivery, state: 'draft' as const }] }],
        { ...pr, state: 'draft' },
      )?.querySelectorAll('a'),
    ).toHaveLength(3);
  });

  it('ignores terminal duplicate bindings of the selected PR when resolving ownership', () => {
    const terminalSibling = {
      ...down.prs![0]!,
      state: 'merged' as const,
    };
    const view = detail([
      up,
      { ...down, prs: [terminalSibling, down.prs![0]!] },
    ]);
    expect(view?.querySelectorAll('a')).toHaveLength(3);
  });

  it('does not expose daemon comparisons in read-only detail', () => {
    const view = detail([up, down], pr, true);
    expect(view?.querySelectorAll('a')).toHaveLength(1);
    expect(view?.textContent).not.toContain('merge base');
  });
  it.each([
    'http://github.com/o/r/pull/2',
    'https://user@github.com/o/r/pull/2',
    `${repo}/pull/3`,
    `${repo}/pull/2/evil`,
  ])('rejects %s', (url) => {
    expect(detail([up, down], { ...pr, url })).toBeNull();
  });
});
