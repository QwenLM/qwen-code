// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonAutofixPrWatch,
  DaemonPrWatchDiagnosticEntry,
} from '../../daemon/workspace/types';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import type { ClassifiedFleetPr } from './watch-fleet-model';
import {
  WatchCompactRow,
  type WatchCompactRowLinkGroup,
  type WatchCompactRowSelection,
  type WatchCompactRowWatch,
} from './WatchCompactRow';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function render(
  element: ReactElement,
  language: WebShellLanguage = 'en',
) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(<I18nProvider language={language}>{element}</I18nProvider>);
  });
}

async function click(element: Element | null) {
  expect(element).not.toBeNull();
  await act(async () => {
    (element as HTMLElement).click();
  });
}

function row() {
  return container!.querySelector<HTMLElement>(
    '[data-testid="watch-compact-row"]',
  );
}

function toggleButton() {
  return container!.querySelector<HTMLButtonElement>(
    '[data-testid="watch-compact-toggle"]',
  );
}

function details() {
  return container!.querySelector<HTMLElement>(
    '[data-testid="watch-compact-details"]',
  );
}

function makeWatch(
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 12,
    repo: 'o/r',
    host: 'github.com',
    url: 'https://github.com/o/r/pull/12',
    headRefName: 'feat',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'owner-session',
    preparedAt: null,
    lastCheck: null,
    checkedRecently: true,
    lastRound: null,
    stopped: null,
    watch: {
      every: 2,
      reply: true,
      resolve: true,
      instructions: '',
      task: 'feedc0ffee12',
    },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    inPlace: false,
    fix: null,
    ...overrides,
  };
}

function makeWatchRow(
  overrides: Partial<WatchCompactRowWatch> = {},
): WatchCompactRowWatch {
  return {
    key: 'github.com/o/r#12',
    title: 'Fix login redirect',
    workspaceCwd: '/w/main',
    watch: makeWatch(),
    owner: 'owner-session',
    ...overrides,
  };
}

function makeLinkGroup(): WatchCompactRowLinkGroup {
  return {
    key: 'github.com/o/r#4',
    url: 'https://github.com/o/r/pull/4',
    links: [
      {
        url: 'https://github.com/o/r/pull/4',
        kind: 'binding',
        role: 'review',
        sessionId: 'link-session',
        cwd: '/w/linked',
        activity: {
          observedAt: '2026-01-01T00:00:00.000Z',
          checks: 'failing',
          unresolvedReviewThreads: 2,
          unresolvedReviewThreadsTruncated: true,
          mergeable: 'conflicting',
        },
      },
    ],
    channels: new Set(['bot · /w/linked']),
  };
}

function makeCatalogItem(
  overrides: Partial<ClassifiedFleetPr> = {},
): ClassifiedFleetPr {
  return {
    prKey: 'github.com/o/r#8',
    prNumber: 8,
    prUrl: 'https://github.com/o/r/pull/8',
    canStart: true,
    bucket: 'needs_human',
    isActivelyWatched: false,
    isQueued: false,
    isAutonomous: false,
    hasConflict: false,
    needsHumanCount: 2,
    pendingStart: false,
    title: 'Fix checkout race',
    activity: {
      observedAt: '2026-01-01T00:00:00.000Z',
      checks: 'passing',
      reviewDecision: 'changes_requested',
    },
    ...overrides,
  };
}

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

describe('WatchCompactRow', () => {
  it('renders a watch in two compact lines and expands into session actions', async () => {
    const onOpenSession = vi.fn();
    const onStop = vi.fn();
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        workspaceLabel="qwen-code"
        onOpenSession={onOpenSession}
        onStop={onStop}
      />,
    );

    const element = row();
    expect(element?.dataset['kind']).toBe('watch');
    expect(element?.dataset['expanded']).toBe('false');
    expect(element?.dataset['prKey']).toBe('github.com/o/r#12');
    expect(element?.dataset['prLink']).toBe('github.com/o/r#12');

    const link = element?.querySelector<HTMLAnchorElement>('a');
    expect(link?.textContent).toBe('o/r#12');
    expect(link?.getAttribute('href')).toBe('https://github.com/o/r/pull/12');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(element?.textContent).toContain('Watching');
    expect(element?.textContent).toContain(
      'qwen-code · Fix login redirect · Pushes 1/10 · Not checked yet',
    );
    expect(details()).toBeNull();
    expect(container?.textContent).not.toContain('Open session');

    const toggle = toggleButton();
    expect(toggle?.tagName).toBe('BUTTON');
    expect(toggle?.getAttribute('type')).toBe('button');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.getAttribute('aria-label')).toBe('Expand o/r#12');

    await click(toggle);
    expect(toggleButton()?.getAttribute('aria-expanded')).toBe('true');
    expect(toggleButton()?.getAttribute('aria-label')).toBe('Collapse o/r#12');
    expect(toggleButton()?.getAttribute('aria-controls')).toBe(details()?.id);
    expect(details()?.textContent).toContain('Autofix');
    expect(details()?.textContent).toContain('qwen-code');
    expect(details()?.textContent).toContain('Pushes 1/10 · Not checked yet');

    const openSession = Array.from(
      details()!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Open session');
    expect(openSession).toBeDefined();
    await click(openSession ?? null);
    expect(onOpenSession).toHaveBeenCalledTimes(1);

    const stop = Array.from(
      details()!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Stop watch');
    expect(stop).toBeDefined();
    await click(stop ?? null);
    expect(onStop).toHaveBeenCalledTimes(1);

    await click(toggleButton());
    expect(details()).toBeNull();
  });

  it('keeps the PR number outside the truncating repository name', async () => {
    const repo = `owner/${'long-repository-'.repeat(5)}`;
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow({
          watch: makeWatch({
            repo,
            pr: 12345,
            url: `https://github.com/${repo}/pull/12345`,
          }),
        })}
      />,
    );
    const link = row()!.querySelector('a')!;
    expect(link.getAttribute('aria-label')).toBe(`${repo}#12345`);
    expect(link.firstElementChild?.textContent).toBe(repo);
    expect(link.lastElementChild?.textContent).toBe('#12345');
  });

  it('supports controlled and default expansion', async () => {
    const onExpandedChange = vi.fn();
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        expanded={false}
        onExpandedChange={onExpandedChange}
      />,
    );
    await click(toggleButton());
    expect(onExpandedChange).toHaveBeenCalledWith(true);
    expect(details()).toBeNull();

    act(() => root?.unmount());
    container?.remove();
    await render(
      <WatchCompactRow kind="watch" row={makeWatchRow()} defaultExpanded />,
    );
    expect(details()).not.toBeNull();
    expect(row()?.dataset['expanded']).toBe('true');
    await click(toggleButton());
    expect(details()).toBeNull();
  });

  it('exposes an optional selection slot without interfering with expansion', async () => {
    const onCheckedChange = vi.fn();
    const selection: WatchCompactRowSelection = {
      checked: false,
      onCheckedChange,
      label: 'Select o/r#12',
    };
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        selection={selection}
      />,
    );

    const checkbox = container?.querySelector<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkbox?.getAttribute('aria-label')).toBe('Select o/r#12');
    expect(row()?.dataset['selected']).toBe('false');
    expect(details()).toBeNull();

    await click(checkbox!.closest('label'));
    expect(onCheckedChange).toHaveBeenCalledExactlyOnceWith(true);
    expect(details()).toBeNull();
    expect(row()?.dataset['expanded']).toBe('false');

    act(() => root?.unmount());
    container?.remove();
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        selection={{ ...selection, checked: true }}
      />,
    );
    expect(
      container?.querySelector<HTMLInputElement>('input[type="checkbox"]')
        ?.checked,
    ).toBe(true);
    expect(row()?.dataset['selected']).toBe('true');
  });

  it('renders link-only rows with activity summary and full link details on demand', async () => {
    const onOpenSession = vi.fn();
    const actionClick = vi.fn();
    await render(
      <WatchCompactRow
        kind="link-only"
        group={makeLinkGroup()}
        onOpenSession={onOpenSession}
        action={
          <button type="button" onClick={actionClick}>
            Watch PR
          </button>
        }
      />,
    );

    expect(row()?.dataset['kind']).toBe('link-only');
    expect(row()?.dataset['prLink']).toBe('github.com/o/r#4');
    expect(row()?.textContent).toContain('github.com/o/r#4');
    expect(row()?.textContent).toContain('Checks failing');
    expect(row()?.textContent).toContain('Unresolved threads: 2+');
    expect(row()?.textContent).toContain('Merge status: Conflicting');
    expect(row()?.textContent).toContain('Recent Channels: bot · /w/linked');
    expect(details()).toBeNull();
    expect(container?.textContent).not.toContain('Bound · Review');

    await click(toggleButton());
    expect(details()?.textContent).toContain('Bound · Review');
    expect(details()?.textContent).toContain('bot · /w/linked');
    const sessionButton = Array.from(
      details()!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) =>
      button.textContent?.includes('/w/linked · link-session'),
    );
    expect(sessionButton).toBeDefined();
    await click(sessionButton ?? null);
    expect(onOpenSession).toHaveBeenCalledWith('link-session', '/w/linked');

    const action = Array.from(
      details()!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Watch PR');
    await click(action ?? null);
    expect(actionClick).toHaveBeenCalledTimes(1);
  });

  it('renders catalog-only rows with bucket status, badges and action in details', async () => {
    const actionClick = vi.fn();
    await render(
      <WatchCompactRow
        kind="catalog-only"
        item={makeCatalogItem()}
        action={
          <button type="button" onClick={actionClick}>
            Start watching
          </button>
        }
      />,
    );

    expect(row()?.dataset['kind']).toBe('catalog-only');
    expect(row()?.dataset['prKey']).toBe('github.com/o/r#8');
    expect(row()?.dataset['prFleetItem']).toBe('github.com/o/r#8');
    expect(row()?.querySelector('a')?.textContent).toBe('github.com/o/r#8');
    expect(row()?.querySelector('a')?.getAttribute('href')).toBe(
      'https://github.com/o/r/pull/8',
    );
    expect(row()?.textContent).toContain('Needs Human (2)');
    expect(row()?.textContent).toContain('Fix checkout race');
    expect(row()?.textContent).toContain('CI passing');
    expect(details()).toBeNull();

    await click(toggleButton());
    expect(
      details()?.querySelector('[data-testid="watch-fleet-pr-badges"]'),
    ).not.toBeNull();
    expect(details()?.textContent).toContain('Fix checkout race');
    const action = Array.from(
      details()!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Start watching');
    await click(action ?? null);
    expect(actionClick).toHaveBeenCalledTimes(1);
  });

  it('gives catalog-only open-session buttons distinct accessible names per PR', async () => {
    const onOpenFirst = vi.fn();
    const onOpenSecond = vi.fn();
    await render(
      <>
        <WatchCompactRow
          kind="catalog-only"
          item={makeCatalogItem({
            prKey: 'github.com/o/r#8',
            prUrl: 'https://github.com/o/r/pull/8',
          })}
          onOpenSession={onOpenFirst}
        />
        <WatchCompactRow
          kind="catalog-only"
          item={makeCatalogItem({
            prKey: 'github.com/o/r#9',
            prNumber: 9,
            prUrl: 'https://github.com/o/r/pull/9',
          })}
          onOpenSession={onOpenSecond}
        />
      </>,
    );
    const rows = Array.from(
      container!.querySelectorAll<HTMLElement>(
        '[data-testid="watch-compact-row"]',
      ),
    );
    expect(rows).toHaveLength(2);
    for (const item of rows) {
      await click(
        item.querySelector<HTMLButtonElement>(
          '[data-testid="watch-compact-toggle"]',
        ),
      );
    }
    const buttons = Array.from(
      container!.querySelectorAll<HTMLButtonElement>(
        '[data-testid="watch-catalog-open-session"]',
      ),
    );
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.getAttribute('aria-label')).toBe(
      'Open session github.com/o/r#8',
    );
    expect(buttons[1]!.getAttribute('aria-label')).toBe(
      'Open session github.com/o/r#9',
    );
    expect(buttons[0]!.getAttribute('aria-label')).not.toBe(
      buttons[1]!.getAttribute('aria-label'),
    );
    await click(buttons[0]);
    await click(buttons[1]);
    expect(onOpenFirst).toHaveBeenCalledTimes(1);
    expect(onOpenSecond).toHaveBeenCalledTimes(1);
  });

  it('uses existing localized expand/collapse labels', async () => {
    await render(
      <WatchCompactRow kind="watch" row={makeWatchRow()} />,
      'zh-CN',
    );
    expect(toggleButton()?.getAttribute('aria-label')).toBe('展开 o/r#12');
    await click(toggleButton());
    expect(toggleButton()?.getAttribute('aria-label')).toBe('收起 o/r#12');
  });

  it('shows a diagnostic badge and expanded diagnostic details only for abnormal watches', async () => {
    const diagnostic: DaemonPrWatchDiagnosticEntry = {
      key: 'github.com/o/r#12',
      observedAt: '2026-01-01T00:00:00.000Z',
      eval: {
        awaitingBaseline: 'checks',
        checksPending: true,
        checksAwaitedSince: '2026-01-01T00:00:00.000Z',
      },
      ended: false,
      pendingCount: 1,
      pendingKinds: ['checks_passed'],
    };
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        watchDiagnostic={diagnostic}
      />,
    );
    expect(
      container
        ?.querySelector('[data-testid="watch-diagnostic-badge"]')
        ?.getAttribute('aria-label'),
    ).toContain('Pending watch events: 1');
    expect(
      container?.querySelector('[data-testid="watch-diagnostic-details"]'),
    ).toBeNull();
    await click(toggleButton());
    expect(details()?.textContent).toContain('github.com/o/r#12');
    expect(details()?.textContent).toContain('checks not confirmed');
    expect(details()?.textContent).toContain('1 pending: checks_passed');

    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow()}
        watchDiagnostic={{
          ...diagnostic,
          pendingCount: 0,
          eval: { checksPending: false },
        }}
      />,
    );
    expect(
      container?.querySelector('[data-testid="watch-diagnostic-badge"]'),
    ).toBeNull();
  });

  it('renders health labels/data-phase on collapsed watch and catalog rows with terminal precedence', async () => {
    const cases: Array<
      [
        NonNullable<DaemonAutofixPrWatch['health']>,
        string,
        string,
        'merged' | null,
      ]
    > = [
      ['initializing', 'First round', 'initializing', null],
      ['stalled', 'Interrupted', 'stalled', null],
      ['degraded', 'Degraded', 'degraded', null],
      ['paused', 'Paused', 'paused', null],
      ['needs_human', 'Needs your decision', 'needs_human', null],
      ['completed', 'Completed', 'completed', null],
      ['completed', 'PR merged — the watch can be stopped', 'merged', 'merged'],
    ];
    for (const [health, label, phase, stopped] of cases) {
      const base = makeWatchRow();
      await render(
        <WatchCompactRow
          kind="watch"
          row={{ ...base, watch: { ...base.watch, health, stopped } }}
        />,
      );
      const chip = row()?.querySelector<HTMLElement>('[data-phase]');
      expect([chip?.dataset['phase'], chip?.textContent]).toEqual([
        phase,
        label,
      ]);
    }
    await render(
      <WatchCompactRow
        kind="catalog-only"
        item={{
          ...makeCatalogItem(),
          bucket: 'needs_human',
          needsHumanCount: 0,
          watchEntry: {
            watch: { ...makeWatchRow().watch, health: 'stalled' },
            phase: 'idle',
            idleCheckedOnce: true,
            needsHumanCount: 0,
          },
        }}
      />,
    );
    expect(row()?.textContent).toContain('Interrupted');
  });

  it('renders optional quickAction slot on the collapsed row without expanding', async () => {
    const onQuick = vi.fn();
    await render(
      <WatchCompactRow
        kind="catalog-only"
        item={makeCatalogItem({ bucket: 'ready_to_merge' })}
        quickAction={
          <button
            type="button"
            data-testid="custom-quick-merge"
            onClick={onQuick}
          >
            Merge
          </button>
        }
      />,
    );
    expect(details()).toBeNull();
    const btn = container?.querySelector<HTMLButtonElement>(
      '[data-testid="custom-quick-merge"]',
    );
    await click(btn ?? null);
    expect(onQuick).toHaveBeenCalledTimes(1);
    expect(details()).toBeNull();
  });

  it('includes Verification failed text in collapsed catalog-only activity meta when hasFailingVerification is set', async () => {
    await render(
      <WatchCompactRow
        kind="catalog-only"
        item={makeCatalogItem({
          bucket: 'needs_human',
          hasFailingVerification: true,
          activity: {
            observedAt: '2026-12-19T00:00:00Z',
            checks: 'passing',
            reviewDecision: 'approved',
          },
        })}
      />,
    );
    // Collapsed row has no expanded WatchFleetPrBadges, so text must come from activityParts meta.
    expect(details()).toBeNull();
    expect(row()?.textContent).toContain('Verification failed');
  });

  it('shows Verification failed in collapsed meta for watch and link-only rows with current-head failure', async () => {
    const head = 'a'.repeat(40);
    const observedAt = '2026-12-19T00:00:00Z';
    const verification = {
      status: 'failed' as const,
      headSha: head.slice(0, 7),
      updatedAt: observedAt,
    };
    await render(
      <WatchCompactRow
        kind="watch"
        row={makeWatchRow({
          watch: makeWatch({ headSha: head }),
          activity: {
            observedAt,
            headSha: head,
            checks: 'passing',
            reviewDecision: 'approved',
            verification: {
              ...verification,
              headSha: verification.headSha.toUpperCase(),
            },
          },
        })}
      />,
    );
    expect(details()).toBeNull();
    expect(row()?.textContent).toContain('Verification failed');

    const baseLink = makeLinkGroup().links[0]!;
    const group: WatchCompactRowLinkGroup = {
      ...makeLinkGroup(),
      links: [
        {
          ...baseLink,
          role: 'fix',
          activity: {
            observedAt,
            headSha: head,
            checks: 'passing',
            mergeable: 'mergeable',
            verification,
          },
        },
      ],
    };
    await render(
      <WatchCompactRow
        kind="link-only"
        group={group}
        onOpenSession={vi.fn()}
      />,
    );
    expect(details()).toBeNull();
    expect(row()?.textContent).toContain('Verification failed');
  });
});
