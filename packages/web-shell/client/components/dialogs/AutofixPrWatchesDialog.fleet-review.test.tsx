// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonAutofixPrWatch } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hoisted = vi.hoisted(() => ({
  actions: {
    listAutofixPrWatches: vi.fn(),
    listAutofixPrWatchesBatch: vi.fn(),
    listScheduledTasks: vi.fn(),
    listPrLinks: vi.fn(),
    changePrLifecycle: vi.fn(),
  },
  workspaceClient: { tag: 'workspace-client' },
  catalog: {
    sessionsByCwd: new Map<string, unknown[]>(),
    summaries: new Map<string, unknown>(),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => hoisted.actions,
  useWorkspace: () => ({ client: hoisted.workspaceClient }),
}));

vi.mock('../../session-catalog/session-catalog-store', () => ({
  peekSessionCatalogWorkspaceSessions: (
    client: unknown,
    cwd: string | undefined,
  ) => (client ? (hoisted.catalog.sessionsByCwd.get(cwd ?? '') ?? []) : []),
  peekSessionCatalogSummary: (
    client: unknown,
    sessionId: string | undefined,
    cwd: string | undefined,
  ) =>
    client && sessionId
      ? hoisted.catalog.summaries.get(`${cwd ?? ''}\n${sessionId}`)
      : undefined,
  subscribeSessionCatalogWorkspacePages: () => () => undefined,
}));

import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
  type AutofixPrFleetContextValue,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';

const NOW = '2026-12-15T00:00:00Z';

function makeWatch(
  over: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 801,
    repo: 'acme/widgets',
    host: 'github.com',
    url: 'https://github.com/acme/widgets/pull/801',
    headRefName: 'fix/ci',
    headSha: 'a'.repeat(40),
    pushes: 1,
    maxPushes: 10,
    session: 'sess-801',
    preparedAt: NOW,
    lastCheck: NOW,
    checkedRecently: false,
    lastRound: NOW,
    stopped: 'merged',
    watch: { every: 2, reply: true, instructions: '', task: 'task-801' },
    ended: null,
    needsHuman: [],
    worktreeExists: true,
    fix: null,
    ...over,
  };
}

function makeFleet(
  over: Partial<AutofixPrFleetContextValue> = {},
): AutofixPrFleetContextValue {
  return {
    preferences: { mode: 'auto', auditOnStart: false },
    setMode: vi.fn(),
    setAuditOnStart: vi.fn(),
    setStrict: vi.fn(),
    snapshot: null,
    fleetApiAvailable: false,
    fleetMutationAvailable: true,
    directStartAvailable: true,
    pendingPrKeys: new Set(),
    admittedPrKeys: new Set(),
    queuedPrKeys: new Set(),
    busyAction: null,
    batchProgress: null,
    lastNotice: null,
    clearNotice: vi.fn(),
    startWatchNonPreemptive: vi.fn().mockResolvedValue({
      ok: true,
      transport: 'rest',
      queued: false,
    }),
    startBatchWatch: vi.fn().mockResolvedValue({
      total: 0,
      started: 0,
      queued: 0,
      degradedCount: 0,
      failed: [],
    }),
    pauseFleet: vi.fn().mockResolvedValue(undefined),
    resumeFleet: vi.fn().mockResolvedValue(undefined),
    reloadFleet: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function makeCtx(
  lists: ReadonlyMap<
    string,
    { available: boolean; root?: string; watches: DaemonAutofixPrWatch[] }
  > = new Map(),
  opts: {
    loaded?: boolean;
    error?: string | null;
    fleet?: AutofixPrFleetContextValue;
  } = {},
): AutofixPrContextValue {
  const typedLists = lists as unknown as ReadonlyMap<
    string,
    {
      available: boolean;
      root?: string;
      watches: DaemonAutofixPrWatch[];
    }
  >;
  return {
    watchIndex: indexAutofixPrWatches(
      typedLists as never,
      new Map([['', '/repo']]),
    ),
    lists: typedLists as never,
    error: opts.error ?? null,
    loaded: opts.loaded ?? true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    ...(opts.fleet ? { fleet: opts.fleet } : {}),
  };
}

const dialogBaseProps = {
  onRunPrompt: vi.fn(),
  onOpenSession: vi.fn(),
  onStartWatch: vi.fn(),
  defaultWorkspaceCwd: '/repo',
  workspaces: [
    {
      id: 'ws-main',
      cwd: '/repo',
      displayName: 'acme/widgets',
      primary: true,
      trusted: true,
    },
  ],
  onError: vi.fn(),
};

describe('AutofixPrWatchesDialog fleet review regressions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.catalog.sessionsByCwd.clear();
    hoisted.catalog.summaries.clear();
    hoisted.actions.listScheduledTasks.mockResolvedValue([]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      links: [],
      partial: false,
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  async function renderDialog(
    ctx: AutofixPrContextValue,
    extra: Partial<typeof dialogBaseProps> & {
      targetUrl?: string;
      targetNonce?: number;
    } = {},
  ) {
    const props = { ...dialogBaseProps, ...extra };
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={ctx}>
            <AutofixPrWatchesDialog {...props} />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  async function openFinished() {
    const finished = container.querySelector('details')!;
    expect(finished.open).toBe(false);
    await act(async () => {
      const toggled = new Promise((resolve) =>
        finished.addEventListener('toggle', resolve, { once: true }),
      );
      finished.querySelector('summary')!.click();
      await toggled;
    });
  }

  function expand(card: Element) {
    act(() =>
      card
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-compact-toggle"]',
        )!
        .click(),
    );
  }

  function expandAll() {
    act(() => {
      for (const toggle of container.querySelectorAll<HTMLButtonElement>(
        '[data-testid="watch-compact-toggle"]',
      )) {
        toggle.click();
      }
    });
  }

  async function startAllVisible() {
    act(() =>
      container
        .querySelector<HTMLInputElement>(
          '[data-testid="watch-fleet-select-all-input"]',
        )!
        .click(),
    );
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.textContent).toBe('Watch selected (1)');
    await act(async () => start.click());
  }

  it('disables batch selection while watch state is not ready (lists empty, loaded false, error set)', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 101,
            url: 'https://github.com/acme/widgets/pull/101',
            state: 'open',
          },
        ],
      },
    ]);
    const fleet = makeFleet({ fleetApiAvailable: true });
    const ctx = makeCtx(new Map(), {
      loaded: false,
      error: 'watch load failed',
      fleet,
    });
    await renderDialog(ctx);
    const selectAll = container.querySelector<HTMLInputElement>(
      '[data-testid="watch-fleet-select-all-input"]',
    )!;
    expect(selectAll.disabled).toBe(true);
    expect(
      container.querySelector('[data-testid="watch-fleet-selection-count"]')
        ?.textContent,
    ).toBe('0/0 selected');
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.disabled).toBe(true);
    await act(async () => start.click());
    expect(fleet.startBatchWatch).not.toHaveBeenCalled();
  });

  it('resets an active decision filter when a deep link re-targets the page', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 601,
            url: 'https://github.com/acme/widgets/pull/601',
            state: 'open',
            activity: {
              observedAt: NOW,
              commentsObservedAt: NOW,
              isDraft: false,
              reviewDecision: 'approved',
              checks: 'passing',
              mergeable: 'mergeable',
            },
          },
          {
            number: 602,
            url: 'https://github.com/acme/widgets/pull/602',
            state: 'open',
            activity: {
              observedAt: NOW,
              checks: 'failing',
              mergeable: 'conflicting',
            },
          },
        ],
      },
    ]);
    const ctx = makeCtx(new Map(), { fleet: makeFleet() });
    await renderDialog(ctx);
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-ready_to_merge"]',
        )!
        .click();
    });
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#601"]',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#602"]',
      ),
    ).toBeNull();

    await renderDialog(ctx, {
      targetUrl: 'https://github.com/acme/widgets/pull/602',
      targetNonce: 1,
    });
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#602"]',
      ),
    ).not.toBeNull();
  });

  it('keeps terminal watch rows visible after the fleet bar unmounts while a filter was selected', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 610,
            url: 'https://github.com/acme/widgets/pull/610',
            state: 'open',
            activity: {
              observedAt: NOW,
              checks: 'failing',
              mergeable: 'conflicting',
            },
          },
        ],
      },
    ]);
    await renderDialog(makeCtx(new Map(), { fleet: makeFleet() }));
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-needs_human"]',
        )!
        .click();
    });
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#610"]',
      ),
    ).not.toBeNull();

    hoisted.catalog.sessionsByCwd.clear();
    const mergedWatch = makeWatch({
      pr: 801,
      url: 'https://github.com/acme/widgets/pull/801',
      stopped: 'merged',
    });
    const lists = new Map([
      [
        '',
        {
          available: true,
          root: '/repo',
          watches: [mergedWatch],
        },
      ],
    ]);
    const ctx = makeCtx(lists, { fleet: makeFleet() });
    await renderDialog(ctx);
    expect(
      container.querySelector('[data-pr-link="github.com/acme/widgets#801"]'),
    ).not.toBeNull();
  });

  it('skips review-provenance catalog bindings from fleet cards and batch selection', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Review session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 701,
            url: 'https://github.com/acme/widgets/pull/701',
            state: 'open',
            source: 'review',
          },
          {
            number: 702,
            url: 'https://github.com/acme/widgets/pull/702',
            state: 'open',
          },
        ],
      },
    ]);
    const fleet = makeFleet({ fleetApiAvailable: true });
    await renderDialog(makeCtx(new Map(), { fleet }));
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#701"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#702"]',
      ),
    ).not.toBeNull();
    await startAllVisible();
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests.map((request) => request.prNumber)).toEqual([702]);
  });

  it('deduplicates a canonical-equivalent link and catalog spelling into one card', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 9,
            url: 'https://github.com/acme/widgets/pull/9',
            state: 'open',
          },
        ],
      },
    ]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://www.github.com.:443/acme/widgets/pull/9',
          sessionId: 'sess-9',
          kind: 'binding',
          role: 'fix',
        },
      ],
    });
    const fleet = makeFleet({ fleetApiAvailable: true });
    await renderDialog(makeCtx(new Map(), { fleet }));
    expect(container.querySelectorAll('[data-pr-fleet-item]').length).toBe(0);
    expect(container.querySelectorAll('[data-pr-link]').length).toBe(1);
    expect(
      container.querySelector('[data-testid="watch-fleet-select-all"]')
        ?.textContent,
    ).toContain('Select all (1)');
  });

  it('keeps a merged watch card and its cleanup action visible under a decision filter', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 702,
            url: 'https://github.com/acme/widgets/pull/702',
            state: 'open',
            activity: {
              observedAt: NOW,
              checks: 'failing',
              mergeable: 'conflicting',
            },
          },
        ],
      },
    ]);
    const mergedWatch = makeWatch({
      pr: 801,
      url: 'https://github.com/acme/widgets/pull/801',
      stopped: 'merged',
    });
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [mergedWatch] }],
    ]);
    await renderDialog(
      makeCtx(lists, { fleet: makeFleet({ fleetApiAvailable: true }) }),
    );
    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-needs_human"]',
        )!
        .click();
    });
    await openFinished();
    const mergedCard = container.querySelector(
      '[data-pr-link="github.com/acme/widgets#801"]',
    );
    expect(mergedCard).not.toBeNull();
    expand(mergedCard!);
    expect(mergedCard?.textContent).toContain('Clean up');
  });

  it('does not classify a merged PR link as open/unwatched or include it in batch selection', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 951,
            url: 'https://github.com/acme/widgets/pull/951',
            state: 'merged',
          },
          {
            number: 952,
            url: 'https://github.com/acme/widgets/pull/952',
            state: 'open',
          },
        ],
      },
    ]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/acme/widgets/pull/951',
          sessionId: 'sess-951',
          kind: 'binding',
          role: 'fix',
        },
      ],
    });
    const fleet = makeFleet({ fleetApiAvailable: true });
    await renderDialog(makeCtx(new Map(), { fleet }));
    const mergedCard = container.querySelector(
      '[data-pr-link="github.com/acme/widgets#951"]',
    );
    expect(mergedCard).not.toBeNull();
    expand(mergedCard!);
    expect(mergedCard?.querySelector('[data-fleet-badge]')).toBeNull();
    await startAllVisible();
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests.map((request) => request.prNumber)).toEqual([952]);
  });

  it('preserves an ended watch options in the batch fallback prompt', async () => {
    const endedWatch = makeWatch({
      pr: 901,
      url: 'https://github.com/acme/widgets/pull/901',
      stopped: null,
      ended: { at: NOW, reason: 'stopped' },
      inPlace: true,
      watch: {
        every: 60,
        reply: false,
        resolve: false,
        instructions: 'focus on tests',
        task: 'task-901',
      },
    } as Partial<DaemonAutofixPrWatch>);
    const lists = new Map([
      [
        '',
        {
          available: true,
          root: '/repo',
          watches: [endedWatch],
        },
      ],
    ]);
    const fleet = makeFleet({ fleetApiAvailable: true });
    await renderDialog(makeCtx(lists, { fleet }));
    expect(
      container.querySelector('[data-testid="watch-fleet-selection-count"]')
        ?.textContent,
    ).toBe('0/0 selected');
    await openFinished();
    await startAllVisible();
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prNumber).toBe(901);
    expect(requests[0]!.fallbackPrompt).toBe(
      '/autofix-pr https://github.com/acme/widgets/pull/901 --in-place --watch --every 60 --no-reply --no-resolve focus on tests',
    );
  });

  it('orders active rows by urgency across catalog, watch and link sources', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 803,
            url: 'https://github.com/acme/widgets/pull/803',
            state: 'open',
            activity: {
              observedAt: NOW,
              reviewDecision: 'approved',
              checks: 'failing',
            },
          },
        ],
      },
    ]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/acme/widgets/pull/802',
          sessionId: 'sess-link',
          kind: 'binding',
          role: 'fix',
          activity: { observedAt: NOW, checks: 'failing' },
        },
      ],
    });
    const idle = makeWatch({ stopped: null, checkedRecently: false });
    const watching = makeWatch({
      pr: 800,
      url: 'https://github.com/acme/widgets/pull/800',
      stopped: null,
      checkedRecently: true,
    });
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [watching, idle] }],
    ]);
    await renderDialog(makeCtx(lists, { fleet: makeFleet() }));
    expect(
      Array.from(container.querySelectorAll('[data-pr-key]'), (row) =>
        row.getAttribute('data-pr-key'),
      ),
    ).toEqual([
      'github.com/acme/widgets#803',
      'github.com/acme/widgets#801',
      'github.com/acme/widgets#802',
      'github.com/acme/widgets#800',
    ]);
  });

  it('hoists a catalog-only deep-link target ahead of other catalog-only cards', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 981,
            url: 'https://github.com/acme/widgets/pull/981',
            state: 'open',
          },
          {
            number: 982,
            url: 'https://github.com/acme/widgets/pull/982',
            state: 'open',
          },
        ],
      },
    ]);
    await renderDialog(makeCtx(new Map(), { fleet: makeFleet() }), {
      targetUrl: 'https://github.com/acme/widgets/pull/982',
      targetNonce: 1,
    });
    const cards = container.querySelectorAll('[data-pr-fleet-item]');
    expect(cards.length).toBe(2);
    expect(cards[0]!.getAttribute('data-pr-fleet-item')).toBe(
      'github.com/acme/widgets#982',
    );
  });

  it('hoists a catalog-only deep-link target ahead of watch cards', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 981,
            url: 'https://github.com/acme/widgets/pull/981',
            state: 'open',
          },
          {
            number: 982,
            url: 'https://github.com/acme/widgets/pull/982',
            state: 'open',
          },
        ],
      },
    ]);
    const mergedWatch = makeWatch({
      pr: 801,
      url: 'https://github.com/acme/widgets/pull/801',
      stopped: 'merged',
    });
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [mergedWatch] }],
    ]);
    await renderDialog(
      makeCtx(lists, { fleet: makeFleet({ fleetApiAvailable: true }) }),
      {
        targetUrl: 'https://github.com/acme/widgets/pull/982',
        targetNonce: 1,
      },
    );
    const cards = container.querySelectorAll(
      '[data-pr-link], [data-pr-fleet-item]',
    );
    expect(cards[0]?.getAttribute('data-pr-fleet-item')).toBe(
      'github.com/acme/widgets#982',
    );
  });

  it('skips review-role PR links from fleet classification and batch selection', async () => {
    hoisted.catalog.sessionsByCwd.set('/repo', [
      {
        sessionId: 'sess-cat',
        displayName: 'Catalog session',
        workspaceCwd: '/repo',
        prs: [
          {
            number: 704,
            url: 'https://github.com/acme/widgets/pull/704',
            state: 'open',
          },
        ],
      },
    ]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/acme/widgets/pull/703',
          sessionId: 'sess-review',
          kind: 'binding',
          role: 'review',
        },
      ],
    });
    const fleet = makeFleet({ fleetApiAvailable: true });
    await renderDialog(makeCtx(new Map(), { fleet }));
    const reviewCard = container.querySelector(
      '[data-pr-link="github.com/acme/widgets#703"]',
    );
    expect(reviewCard).not.toBeNull();
    expand(reviewCard!);
    expect(reviewCard?.querySelector('[data-fleet-badge]')).toBeNull();
    expect(
      reviewCard?.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
    expect(
      container.querySelector(
        '[data-pr-fleet-item="github.com/acme/widgets#703"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="watch-fleet-select-all"]')
        ?.textContent,
    ).toContain('(1)');
    await startAllVisible();
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests.map((request) => request.prNumber)).toEqual([704]);

    act(() => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-ready_to_merge"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-pr-link="github.com/acme/widgets#703"]'),
    ).toBeNull();
  });

  it('keeps Ready to Merge hidden while /pr-links is pending or fails, and restores it after a fresh ready snapshot', async () => {
    const url = 'https://github.com/acme/widgets/pull/812';
    const ready = (at: string, reviewDecision: 'approved' | null) => ({
      observedAt: at,
      commentsObservedAt: at,
      headSha: 'a'.repeat(40),
      isDraft: false,
      reviewDecision,
      checks: 'passing' as const,
      unresolvedReviewThreads: 0,
      mergeable: 'mergeable' as const,
      mergeStateStatus: 'clean' as const,
    });
    const link = (at: string, reviewDecision: 'approved' | null) => ({
      url,
      sessionId: 'sess-812',
      kind: 'binding' as const,
      role: 'fix' as const,
      activity: ready(at, reviewDecision),
    });
    hoisted.catalog.summaries.set('/repo\nsess-801', {
      workspaceCwd: '/repo',
      prs: [
        { number: 812, url, state: 'open', activity: ready(NOW, 'approved') },
      ],
    });
    const watch = makeWatch({
      pr: 812,
      url,
      stopped: null,
      checkedRecently: true,
    });
    const lists = () =>
      new Map([['', { available: true, root: '/repo', watches: [watch] }]]);
    let finish: (value: {
      partial: boolean;
      links: unknown[];
    }) => void = () => {};
    hoisted.actions.listPrLinks.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const fleet = makeFleet({ fleetApiAvailable: true });
    const expectNoMerge = () => {
      expect(
        container.querySelector('[data-testid="watch-fleet-row-merge"]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="watch-fleet-batch-merge"]'),
      ).toBeNull();
    };
    await renderDialog(makeCtx(lists(), { fleet }));
    expectNoMerge();
    await act(async () => {
      finish({
        partial: false,
        links: [link('2026-12-16T00:00:00Z', null)],
      });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expectNoMerge();
    hoisted.actions.listPrLinks.mockRejectedValueOnce(new Error('503'));
    await renderDialog(makeCtx(lists(), { fleet }));
    expectNoMerge();
    hoisted.actions.listPrLinks.mockResolvedValueOnce({
      partial: true,
      links: [link('2026-12-17T00:00:00Z', 'approved')],
    });
    await renderDialog(makeCtx(lists(), { fleet }));
    expect(
      container.querySelector('[data-testid="watch-fleet-row-merge"]'),
    ).not.toBeNull();
  });
  const renderRepoWatches = async (
    watches: DaemonAutofixPrWatch[],
    fleet = makeFleet(),
  ) => {
    await renderDialog(
      makeCtx(new Map([['', { available: true, root: '/repo', watches }]]), {
        fleet,
      }),
    );
    expandAll();
  };
  const buttonsNamed = (label: string) =>
    Array.from(container.querySelectorAll<HTMLButtonElement>('button')).filter(
      (b) => b.textContent === label,
    );

  it.each(['degraded', 'stalled'] as const)(
    'resumes %s once, without overriding the saved mode or falling back on refusal',
    async (health) => {
      const watch = makeWatch({
        health,
        stopped: null,
        checkedRecently: true,
        watch: {
          every: 2,
          reply: true,
          instructions: '',
          task: '123456abcdef',
        },
      });
      hoisted.actions.listScheduledTasks.mockResolvedValue([
        {
          prompt: 'Run /autofix-pr tick acme/widgets#801 --task 123456abcdef',
          sessionId: watch.session,
        },
      ]);
      const rejected = new Error('not admitted');
      dialogBaseProps.onRunPrompt.mockRejectedValueOnce(rejected);
      await renderRepoWatches([watch]);
      const resume = buttonsNamed('Resume watch')[0]!;
      await act(async () => {
        resume.click();
        resume.click();
      });
      expect(dialogBaseProps.onRunPrompt.mock.calls).toEqual([
        ['/autofix-pr resume 801', 'sess-801', '/repo'],
      ]);
      expect(dialogBaseProps.onError).toHaveBeenCalledWith(
        rejected,
        expect.any(String),
      );
      expect(dialogBaseProps.onStartWatch).not.toHaveBeenCalled();
      expect(resume.disabled).toBe(false);
    },
  );

  it.each(['stalled', 'degraded'] as const)(
    'dispatches %s native recovery without a cron, without claiming success',
    async (health) => {
      await renderRepoWatches([
        makeWatch({ health, stopped: null, nativeWorkspaceId: 'ws-main' }),
      ]);
      await act(async () => {
        buttonsNamed('Resume watch')[0]!.click();
      });
      expect(dialogBaseProps.onRunPrompt.mock.calls).toEqual([
        ['/autofix-pr resume 801', 'sess-801', '/repo'],
      ]);
      expect(dialogBaseProps.onStartWatch).not.toHaveBeenCalled();
      expect(container.textContent).toContain('Resume watch');
    },
  );

  it.each(['same', 'different session', 'different clone'])(
    'requires the native checkout to confirm the watch: %s',
    async (caseName) => {
      const watch = makeWatch({
        nativeWorkspaceId: 'linked',
        stopped: null,
        health: 'stalled',
      });
      const linked =
        caseName === 'different session'
          ? { ...watch, session: 'other' }
          : caseName === 'different clone'
            ? { ...watch, nativeWorkspaceId: undefined }
            : watch;
      const lists = new Map([
        ['', { available: true, root: '/repo', watches: [watch] }],
        [
          'linked',
          {
            available: true,
            root: caseName === 'different clone' ? '/other' : '/repo',
            watches: [linked],
          },
        ],
      ]);
      await renderDialog(makeCtx(lists, { fleet: makeFleet() }), {
        workspaces: [
          ...dialogBaseProps.workspaces,
          {
            ...dialogBaseProps.workspaces[0],
            primary: false,
            id: 'linked',
            cwd: '/linked',
          },
        ],
      });
      expandAll();
      const buttons = buttonsNamed('Resume watch');
      if (caseName !== 'same') {
        expect(buttons).toHaveLength(0);
        return;
      }
      expect(buttons).toHaveLength(1);
      await act(async () => {
        buttons[0].click();
      });
      expect(dialogBaseProps.onRunPrompt.mock.calls).toEqual([
        ['/autofix-pr resume 801', 'sess-801', '/linked'],
      ]);
    },
  );

  it.each([
    'foreign workspace',
    'duplicate',
    'missing session',
    'missing task',
    'paused',
    'stopped',
    'wrong repo',
    'healthy',
  ])('does not offer native recovery for %s', async (reason) => {
    const watch = makeWatch({
      nativeWorkspaceId:
        reason === 'foreign workspace' ? 'elsewhere' : 'ws-main',
      health:
        reason === 'paused'
          ? 'paused'
          : reason === 'healthy'
            ? 'watching'
            : 'stalled',
      stopped: reason === 'stopped' ? 'closed' : null,
      ...(reason === 'missing session' ? { session: ' ' } : {}),
      ...(reason === 'missing task' ? { watch: null } : {}),
      ...(reason === 'wrong repo' ? { repo: 'other/widgets' } : {}),
    });
    await renderRepoWatches(reason === 'duplicate' ? [watch, watch] : [watch]);
    expect(container.textContent).not.toMatch(/Resume watch|Restart watch/);
  });

  it.each([
    'wrong host',
    'duplicate task',
    'wrong session',
    'paused',
    'unscheduled',
  ])('guides rather than dispatching for %s', async (reason) => {
    const watch = makeWatch({
      health: reason === 'paused' ? 'paused' : 'stalled',
      stopped: null,
      host: reason === 'wrong host' ? 'other.example' : 'github.com',
      watch:
        reason === 'unscheduled'
          ? null
          : { every: 2, reply: true, instructions: '', task: '123456abcdef' },
    });
    const task = {
      prompt: 'Run /autofix-pr tick acme/widgets#801 --task 123456abcdef',
      sessionId: reason === 'wrong session' ? 'other' : watch.session,
    };
    hoisted.actions.listScheduledTasks.mockResolvedValue(
      reason === 'duplicate task' ? [task, task] : [task],
    );
    await renderRepoWatches([watch]);
    expect(container.textContent).toContain(
      reason === 'paused' ? 'Paused' : 'original session',
    );
    expect(container.textContent).not.toMatch(/Resume watch|Restart watch/);
  });

  it('disables the watch-row Resume while the batch has admitted its PR', async () => {
    hoisted.actions.listScheduledTasks.mockResolvedValue([
      {
        prompt: 'Run /autofix-pr tick acme/widgets#801 --task 123456abcdef',
        sessionId: 'sess-801',
      },
    ]);
    await renderRepoWatches(
      [
        makeWatch({
          health: 'stalled',
          watch: {
            every: 2,
            reply: true,
            instructions: '',
            task: '123456abcdef',
          },
          pr: 801,
          url: 'https://github.com/acme/widgets/pull/801',
          stopped: null,
          ended: null,
          checkedRecently: false,
        }),
      ],
      makeFleet({
        fleetApiAvailable: true,
        admittedPrKeys: new Set(['github.com/acme/widgets#801']),
      }),
    );
    const resumeButton = buttonsNamed('Resume watch')[0];
    expect(resumeButton?.disabled).toBe(true);
    await act(async () => {
      resumeButton!.click();
      await Promise.resolve();
    });
    expect(dialogBaseProps.onStartWatch).not.toHaveBeenCalled();
    expect(dialogBaseProps.onRunPrompt).not.toHaveBeenCalled();
  });
});
