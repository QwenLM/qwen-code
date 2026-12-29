// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type {
  DaemonGitHubPullRequest,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { GitHubPrDetailViewContent } from './GitHubPrDetailViewContent';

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
) {
  const root = document.createElement('div');
  root.innerHTML = renderToStaticMarkup(
    <I18nProvider language="en">
      <GitHubPrDetailViewContent
        pr={selected}
        workspaceCwd="/repo"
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
    expect(detail([up, down], pr, false, [listed])?.textContent).toContain(
      'may be stale',
    );
    expect(
      detail([up, down], pr, false, [
        { ...listed, url: 'https://github.com/o/r/pull/1' },
      ])?.textContent,
    ).not.toContain('stale');
    expect(
      detail([up, down], pr, false, [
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
