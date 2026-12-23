// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const listPrLinks = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ links: [], partial: false }),
);
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => {
  const actions = { listScheduledTasks: async () => [], listPrLinks };
  const client = {
    workspaceByCwd: () => ({
      workspaceGitHubPullRequests: async () => ({ available: false }),
    }),
  };
  return {
    useWorkspaceActions: () => actions,
    useWorkspace: () => ({ client }),
  };
});
const workspaces = ['/main', '/other'].map((cwd, i) => ({
  id: i ? 'other' : 'main',
  cwd,
  primary: !i,
  trusted: true,
  kind: 'ordinary' as const,
}));
function watch(pr: number): DaemonAutofixPrWatch {
  return {
    pr,
    repo: 'o/r',
    host: 'github.com',
    url: `https://github.com/o/r/pull/${pr}`,
    headRefName: 'feat',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'session',
    preparedAt: null,
    lastCheck: null,
    checkedRecently: false,
    lastRound: null,
    stopped: null,
    watch: null,
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
  };
}
const view = document.createElement('div');
let root: Root | undefined;
const onStartWatch = vi.fn().mockResolvedValue(undefined);
const startWatchNonPreemptive = vi.fn().mockResolvedValue({ ok: true });
const binding = {
  url: watch(12).url,
  sessionId: 'binding',
  kind: 'binding',
  role: 'fix',
};
const startBatchWatch = vi.fn().mockResolvedValue({
  total: 1,
  started: 1,
  queued: 0,
  degradedCount: 0,
  failed: [],
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.clearAllMocks();
  listPrLinks.mockReset().mockResolvedValue({ links: [], partial: false });
});
async function render(
  main: DaemonAutofixPrWatchList,
  other?: DaemonAutofixPrWatchList,
  error: string | null = null,
  isWatchStateReady?: (cwd?: string) => boolean,
  overrides?: Partial<AutofixPrContextValue>,
) {
  const lists = new Map([['', main]]);
  if (other) lists.set('other', other);
  const ctx: AutofixPrContextValue = {
    lists,
    loaded: true,
    error,
    reload: vi.fn(),
    watchIndex: indexAutofixPrWatches(
      lists,
      new Map([
        ['', '/main'],
        ['other', '/other'],
      ]),
    ),
    isWatchStateReady: (cwd) =>
      isWatchStateReady
        ? isWatchStateReady(cwd)
        : error === null && lists.has(cwd === '/other' ? 'other' : ''),
    getWatchListForWorkspace: (cwd) =>
      lists.get(cwd === '/other' ? 'other' : ''),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn(),
    startInSession: vi.fn(),
    openWatch: vi.fn(),
    fleet: {
      preferences: { mode: 'auto', auditOnStart: false },
      setMode: vi.fn(),
      setAuditOnStart: vi.fn(),
      snapshot: null,
      fleetApiAvailable: true,
      fleetMutationAvailable: true,
      directStartAvailable: true,
      pendingPrKeys: new Set(),
      admittedPrKeys: new Set(),
      queuedPrKeys: new Set(),
      busyAction: null,
      batchProgress: null,
      lastNotice: null,
      clearNotice: vi.fn(),
      startWatchNonPreemptive,
      startBatchWatch,
      pauseFleet: vi.fn(),
      resumeFleet: vi.fn(),
      reloadFleet: vi.fn(),
    },
    ...overrides,
  };
  root ??= createRoot(view);
  await act(async () =>
    root!.render(
      <I18nProvider language="en">
        <AutofixPrContext.Provider value={ctx}>
          <AutofixPrWatchesDialog
            onRunPrompt={vi.fn()}
            onOpenSession={vi.fn()}
            onStartWatch={onStartWatch}
            defaultWorkspaceCwd="/main"
            workspaces={workspaces}
            onError={vi.fn()}
          />
        </AutofixPrContext.Provider>
      </I18nProvider>,
    ),
  );
  return ctx;
}
const row = (pr: number) =>
  view.querySelector(`[data-pr-link="github.com/o/r#${pr}"]`)!;
const click = (id: string) =>
  act(() => view.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click());
it('gates Ready to Merge on both workspaces watch-list readiness and restores it', async () => {
  const at = '2026-12-21T10:00:00.000Z';
  const ready = {
    observedAt: at,
    commentsObservedAt: at,
    headSha: 'a'.repeat(40),
    isDraft: false,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    unresolvedReviewThreads: 0,
    mergeable: 'mergeable' as const,
    mergeStateStatus: 'clean' as const,
  };
  listPrLinks.mockImplementation(async (cwd) => ({
    links: [
      {
        url: `https://github.com/o/r/pull/${cwd === '/main' ? 12 : 13}`,
        sessionId: 's',
        kind: 'binding' as const,
        role: 'fix' as const,
        activity: ready,
      },
    ],
    partial: false,
  }));
  const main = { available: true, root: '/main', watches: [watch(12)] };
  const other = { available: true, root: '/other', watches: [watch(13)] };
  const lists = new Map([
    ['', main],
    ['other', other],
  ]);
  const watchIndex = indexAutofixPrWatches(
    lists,
    new Map([
      ['', '/main'],
      ['other', '/other'],
    ]),
  );
  const merges = () =>
    view.querySelectorAll('[data-testid="watch-fleet-row-merge"]').length;
  const renderWith = (readyState: boolean, error: string | null) =>
    render(main, other, error, () => readyState, {
      lists,
      watchIndex,
      error,
      isWatchStateReady: () => readyState,
    });
  await renderWith(true, null);
  await act(async () => {
    await Promise.resolve();
  });
  expect(merges()).toBe(2);
  await renderWith(false, 'batch failed');
  expect(merges()).toBe(0);
  await renderWith(true, null);
  expect(merges()).toBe(2);
});
it('revokes selection after a failed reload even when the retained list still reports ready', async () => {
  const main = { available: true, root: '/main', watches: [watch(12)] };
  await render(main);
  click('watch-fleet-select-all-input');
  expect(row(12).getAttribute('data-selected')).toBe('true');
  await render(main, undefined, 'reload failed');
  expect(row(12).hasAttribute('data-selected')).toBe(false);
  act(() =>
    view
      .querySelector<HTMLElement>('[data-testid="watch-fleet-start-selected"]')
      ?.click(),
  );
  expect(startBatchWatch).not.toHaveBeenCalled();
  await render(main);
  expect(row(12).getAttribute('data-selected')).toBe('false');
});
it('keeps healthy workspaces selectable when another workspace refresh fails', async () => {
  listPrLinks.mockImplementation(async (cwd) => ({
    links: cwd === '/main' ? [binding] : [],
    partial: false,
  }));
  await render(
    { available: true, root: '/main', watches: [] },
    { available: true, root: '/other', watches: [] },
    'other offline',
    (cwd) => cwd === '/main',
  );
  expect(
    row(12).querySelector<HTMLInputElement>('input[type="checkbox"]'),
  ).not.toBeNull();
  click('watch-fleet-select-all-input');
  await act(async () => {
    view
      .querySelector<HTMLElement>('[data-testid="watch-fleet-start-selected"]')!
      .click();
    await Promise.resolve();
  });
  expect(startBatchWatch).toHaveBeenCalledWith([
    expect.objectContaining({ prNumber: 12, workspaceCwd: '/main' }),
  ]);
  // The legacy summary has no per-item results; the started row is still
  // locally admitted so it cannot be selected again immediately.
  expect(row(12).querySelector('input[type="checkbox"]')).toBeNull();
});
it('keeps healthy workspace actions and add-watch available when another workspace fails', async () => {
  await render(
    { available: true, root: '/main', watches: [watch(12)] },
    { available: true, root: '/other', watches: [] },
    'other offline',
    (cwd) => cwd === '/main',
  );
  expect(
    view.querySelector('[data-testid="autofix-pr-add-watch"]'),
  ).not.toBeNull();
  act(() =>
    row(12)
      .querySelector<HTMLElement>('[data-testid="watch-compact-toggle"]')!
      .click(),
  );
  expect(
    Array.from(row(12).querySelectorAll('button')).some((button) =>
      (button.textContent ?? '').includes('Restart watch'),
    ),
  ).toBe(true);
});
it('never pairs an unowned watch with a session in another clone', async () => {
  listPrLinks
    .mockResolvedValueOnce({ links: [], partial: false })
    .mockResolvedValueOnce({ links: [binding], partial: false });
  await render(
    { available: true, root: '/main', watches: [watch(12)] },
    { available: true, root: '/other', watches: [] },
  );
  click('watch-fleet-select-all-input');
  await act(async () =>
    view
      .querySelector<HTMLElement>('[data-testid="watch-fleet-start-selected"]')!
      .click(),
  );
  const [[request]] = startBatchWatch.mock.calls[0];
  expect(request).toMatchObject({ prNumber: 12, workspaceCwd: '/main' });
  expect(request).not.toHaveProperty('sessionId');
});
it('blocks single starts from retained links until the list recovers', async () => {
  listPrLinks.mockImplementation(async (cwd) => ({
    links: cwd === '/main' ? [binding] : [],
    partial: false,
  }));
  const main = { available: true, root: '/main', watches: [] };
  const action = () =>
    row(12).querySelector<HTMLElement>('[data-testid="autofix-pr-action"]');
  await render(main);
  click('watch-compact-toggle');
  expect(action()).not.toBeNull();
  await render(main, undefined, 'reload failed');
  await act(async () => action()?.click());
  expect(startWatchNonPreemptive).not.toHaveBeenCalled();
  expect(view.querySelector('[data-testid="autofix-pr-add-watch"]')).toBeNull();
  await render(main);
  await act(async () => action()!.click());
  expect(startWatchNonPreemptive).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'binding', workspaceCwd: '/main' }),
  );
});
it('blocks an already open start form without losing its draft on refresh failure', async () => {
  const main = { available: true, root: '/main', watches: [] };
  await render(main);
  await act(async () => {
    view
      .querySelector<HTMLElement>('[data-testid="autofix-pr-add-watch"]')!
      .click();
  });
  const input = document.querySelector<HTMLInputElement>(
    '[role="dialog"] input',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(input, '12');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const submit = () =>
    document
      .querySelector<HTMLButtonElement>(
        '[role="dialog"] button[type="submit"]',
      )!
      .click();
  await render(main, undefined, 'reload failed');
  await act(async () => submit());
  expect(onStartWatch).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    'reload failed',
  );
  await render(main);
  await act(async () => submit());
  expect(onStartWatch).toHaveBeenCalledWith(
    expect.objectContaining({ sessionTitle: 'Watch PR #12' }),
  );
});
it('blocks an unreadable PR but not another PR in the same workspace', async () => {
  listPrLinks.mockResolvedValueOnce({ links: [binding], partial: false });
  await render({
    available: true,
    root: '/main',
    watches: [watch(13)],
    unreadable: [{ pr: 12, error: 'invalid' }],
  });
  expect(row(12).hasAttribute('data-selected')).toBe(false);
  expect(row(13).getAttribute('data-selected')).toBe('false');
  act(() =>
    row(12)
      .querySelector<HTMLElement>('[data-testid="watch-compact-toggle"]')!
      .click(),
  );
  expect(row(12).querySelector('[data-testid="autofix-pr-action"]')).toBeNull();
});
it('keeps only the visible clone’s row action when the first clone is hidden, and still batches unrelated PRs', async () => {
  await render(
    {
      available: true,
      root: '/main',
      watches: [
        { ...watch(12), ended: { at: '2026-12-01', reason: 'done' } },
        watch(13),
      ],
    },
    { available: true, root: '/other', watches: [watch(12)] },
  );
  act(() =>
    Array.from(view.querySelectorAll('button'))
      .find((b) => b.textContent === 'Needs attention 2')!
      .click(),
  );
  expect(
    view.querySelectorAll('[data-pr-link="github.com/o/r#12"]'),
  ).toHaveLength(1);
  expect(row(12).hasAttribute('data-selected')).toBe(false);
  act(() =>
    row(12)
      .querySelector<HTMLElement>('[data-testid="watch-compact-toggle"]')!
      .click(),
  );
  await act(async () =>
    Array.from(row(12).querySelectorAll('button'))
      .find((b) => b.textContent === 'Restart watch')!
      .click(),
  );
  expect(onStartWatch).toHaveBeenCalledWith(
    expect.objectContaining({ workspaceCwd: '/other' }),
  );
  click('watch-fleet-select-all-input');
  await act(async () =>
    view
      .querySelector<HTMLElement>('[data-testid="watch-fleet-start-selected"]')!
      .click(),
  );
  expect(startBatchWatch).toHaveBeenCalledWith([
    expect.objectContaining({ prNumber: 13, workspaceCwd: '/main' }),
  ]);
});
it('keeps one batch target for two linked checkouts sharing a clone', async () => {
  const list = { available: true, root: '/main', watches: [watch(12)] };
  await render(list, list);
  expect(
    view.querySelectorAll(
      '[data-testid="watch-compact-row"][data-pr-key="github.com/o/r#12"]',
    ),
  ).toHaveLength(1);
  click('watch-fleet-select-all-input');
  expect(row(12).getAttribute('data-selected')).toBe('true');
  expect(
    view.querySelector('[data-testid="watch-fleet-selection-count"]')
      ?.textContent,
  ).toContain('1/1');
  await act(async () =>
    view
      .querySelector<HTMLElement>('[data-testid="watch-fleet-start-selected"]')!
      .click(),
  );
  expect(startBatchWatch).toHaveBeenCalledWith([
    expect.objectContaining({ prNumber: 12, workspaceCwd: '/main' }),
  ]);
});
it('treats an unavailable workspace list as not batch-selectable', async () => {
  listPrLinks.mockResolvedValueOnce({ links: [binding], partial: false });
  await render({ available: false, root: '/main', watches: [] });
  expect(row(12).querySelector('input[type="checkbox"]')).toBeNull();
  expect(
    view.querySelector<HTMLInputElement>(
      '[data-testid="watch-fleet-select-all-input"]',
    )?.disabled,
  ).toBe(true);
  expect(
    view.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )?.disabled,
  ).toBe(true);
});
it('routes manual refresh through the context refresh and falls back to reload', async () => {
  const main = { available: true, root: '/main', watches: [] };
  const refresh = vi.fn().mockResolvedValue({ ok: true, error: null });
  const reload = vi.fn().mockResolvedValue(undefined);
  await render(main, undefined, null, undefined, { refresh, reload });
  reload.mockClear();
  await act(async () => {
    view
      .querySelector<HTMLButtonElement>('[data-testid="watch-refresh-button"]')!
      .click();
  });
  expect(refresh).toHaveBeenCalledOnce();
  expect(reload).not.toHaveBeenCalled();
  const reloadOnly = vi.fn().mockResolvedValue(undefined);
  await render(main, undefined, null, undefined, { reload: reloadOnly });
  reloadOnly.mockClear();
  await act(async () => {
    view
      .querySelector<HTMLButtonElement>('[data-testid="watch-refresh-button"]')!
      .click();
  });
  expect(reloadOnly).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
});
it('hides watch-row single actions while the list request has an error', async () => {
  const main = { available: true, root: '/main', watches: [watch(12)] };
  const ensureExpanded = () => {
    if (!row(12).querySelector('[data-testid="watch-compact-details"]')) {
      act(() =>
        row(12)
          .querySelector<HTMLElement>('[data-testid="watch-compact-toggle"]')!
          .click(),
      );
    }
  };
  const buttonLabels = () =>
    Array.from(row(12).querySelectorAll('button')).map(
      (button) => button.textContent,
    );
  await render(main);
  ensureExpanded();
  expect(buttonLabels()).toContain('Restart watch');
  await render(main, undefined, 'reload failed');
  ensureExpanded();
  expect(buttonLabels()).not.toContain('Restart watch');
  expect(row(12).querySelector('[data-testid="autofix-pr-action"]')).toBeNull();
  await render(main);
  ensureExpanded();
  expect(buttonLabels()).toContain('Restart watch');
});
it('keeps native stalled watch resume and stop actions available on a healthy workspace when another workspace errored', async () => {
  const stalledNative: DaemonAutofixPrWatch = {
    ...watch(12),
    health: 'stalled',
    nativeWorkspaceId: 'main',
    watch: {
      every: 2,
      reply: true,
      instructions: '',
      task: 'abcdef123456',
    },
  };
  const main = { available: true, root: '/main', watches: [stalledNative] };
  const other = { available: false, root: '/other', watches: [] };
  await render(
    main,
    other,
    'other workspace failed',
    (cwd) => cwd === '/main',
    {
      resolveNativeWatchOwnerCwd: (w) =>
        w.nativeWorkspaceId === 'main' ? '/main' : undefined,
    },
  );
  act(() =>
    row(12)
      .querySelector<HTMLElement>('[data-testid="watch-compact-toggle"]')!
      .click(),
  );
  const buttonLabels = Array.from(row(12).querySelectorAll('button')).map(
    (button) => button.textContent,
  );
  expect(buttonLabels).toContain('Resume watch');
  expect(buttonLabels).toContain('Stop watch');
});
