// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonAutofixPrWatch,
  DaemonAutofixPrWatchList,
  DaemonScheduledTask,
} from '@qwen-code/web-shell/daemon-react-sdk';

const hoisted = vi.hoisted(() => ({
  actions: {
    listAutofixPrWatches: vi.fn(),
    listScheduledTasks: vi.fn(),
    listPrLinks: vi.fn(),
    changePrLifecycle: vi.fn(),
    listChannelEvents: vi.fn(),
    getPrWatchDiagnostics: vi.fn(),
    workspaceGitHubPullRequests: vi.fn(),
  },
  listSessions: vi.fn(),
  client: {} as DaemonClient,
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => hoisted.actions,
  useWorkspace: () => ({
    client: hoisted.client,
    baseUrl: 'http://127.0.0.1:4199',
    token: 'tok',
  }),
}));

import { I18nProvider } from '../../i18n';
import { ZH } from '../../i18n-zh-cn';
import { loadSessionCatalogOnce } from '../../session-catalog/session-catalog-store';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import { WATCH_FIX_ROUND_MESSAGES } from '../watch-fix-round-messages';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
  type AutofixPrFleetContextValue,
} from '../autofixPr/AutofixPrContext';
import { watchDiagnostics } from '../autofixPr/watch-diagnostics-i18n';
import {
  WATCH_FLEET_MESSAGES_ZH,
  WATCH_FLEET_MESSAGES_ZH_TW,
} from '../autofixPr/watch-fleet-messages';
import { watchRefresh } from '../autofixPr/watch-refresh-i18n';
import { watchReliability } from '../autofixPr/watch-reliability-i18n';
import {
  EVENT_INBOX_MESSAGES_ZH,
  EVENT_INBOX_MESSAGES_ZH_TW,
} from '../event-inbox/event-inbox-messages';
import { AUTOFIX_PR_TOOL_MESSAGES } from '../messages/autofix-pr-tool-messages';
import { getAutofixPrSettingsMessages } from '../messages/autofix-pr-settings-messages';
import { SETTINGS_MESSAGES_ZH } from '../../settings/messages';
import {
  partitionVerifyLifecycleItems,
  stripHostFromCanonicalPrKey,
} from '../autofixPr/pr-watch-lifecycle';
import { WORKSPACE_PRS_S2_MESSAGES_ZH_TW } from './workspace-prs-s2-messages';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';

const NOW = '2026-12-26T00:00:00Z';

function zhSample(key: string): string {
  const value = ZH[key];
  expect(typeof value).toBe('string');
  return String(value);
}

function collectMessageStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (typeof value === 'function') {
    out.push(Function.prototype.toString.call(value));
  } else if (Array.isArray(value)) {
    for (const item of value) collectMessageStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectMessageStrings(item, out);
  }
  return out;
}

function makeWorkspace(
  id: string,
  cwd: string,
  primary = false,
): DaemonWorkspaceCapability {
  return { id, cwd, primary, trusted: true };
}

function makeWatch(
  overrides: Partial<DaemonAutofixPrWatch> = {},
): DaemonAutofixPrWatch {
  return {
    pr: 12,
    repo: 'o/r',
    host: 'github.com',
    url: 'https://github.com/o/r/pull/12',
    session: 'sess-1',
    headRefName: 'feat/test',
    headSha: 'a'.repeat(40),
    preparedAt: null,
    worktreeExists: true,
    stopped: null,
    ended: null,
    watch: {
      every: 2,
      reply: false,
      instructions: '',
      task: 'abcdef012345',
    },
    fix: null,
    lastCheck: NOW,
    checkedRecently: true,
    pushes: 0,
    maxPushes: 5,
    lastRound: null,
    needsHuman: [],
    ...overrides,
  };
}

function makeFleet(
  overrides: Partial<AutofixPrFleetContextValue> = {},
): AutofixPrFleetContextValue {
  return {
    snapshot: {
      paused: false,
      running: 0,
      queued: 0,
      maxConcurrent: 2,
      items: [],
      strictSupported: true,
    },
    fleetApiAvailable: true,
    fleetMutationAvailable: true,
    directStartAvailable: true,
    auditMutationAvailable: true,
    preferences: { mode: 'auto', auditOnStart: false, strict: false },
    setMode: vi.fn(),
    setAuditOnStart: vi.fn(),
    setStrict: vi.fn(),
    busyAction: null,
    batchProgress: null,
    lastNotice: null,
    clearNotice: vi.fn(),
    pendingPrKeys: new Set(),
    admittedPrKeys: new Set(),
    queuedPrKeys: new Set(),
    pendingAuditPrKeys: new Set(),
    reloadFleet: vi.fn().mockResolvedValue(undefined),
    pauseFleet: vi.fn().mockResolvedValue(undefined),
    resumeFleet: vi.fn().mockResolvedValue(undefined),
    startWatchNonPreemptive: vi
      .fn()
      .mockResolvedValue({ ok: true, transport: 'rest' }),
    startBatchWatch: vi.fn().mockResolvedValue({
      total: 0,
      started: 0,
      skipped: 0,
      failed: [],
      results: [],
    }),
    triggerAudit: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeCtx(
  lists: ReadonlyMap<string, DaemonAutofixPrWatchList>,
  overrides: Partial<AutofixPrContextValue> = {},
  cwdByKey?: ReadonlyMap<string, string>,
): AutofixPrContextValue {
  return {
    lists,
    watchIndex: indexAutofixPrWatches(lists, cwdByKey),
    loaded: true,
    error: null,
    refreshing: false,
    lastSyncedAt: Date.now(),
    reload: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue({ ok: true, error: null }),
    canStartInWorkspace: () => true,
    locallyStartedPrKeys: new Set(),
    markLocallyStarted: vi.fn(),
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    fleet: makeFleet(),
    ...overrides,
  };
}

function makeTask(
  overrides: Partial<DaemonScheduledTask> = {},
): DaemonScheduledTask {
  return {
    id: 'abcdef012345',
    name: null,
    cron: '*/2 * * * *',
    prompt: 'Run /autofix-pr tick o/r#12 --task abcdef012345',
    recurring: true,
    enabled: true,
    sessionId: 'sess-1',
    createdAt: 0,
    lastFiredAt: null,
    nextRunAt: null,
    runs: [],
    ...overrides,
  };
}

describe('AutofixPrWatchesDialog reliability and UX improvements', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    hoisted.listSessions = vi.fn().mockResolvedValue({
      sessions: [],
      hasMore: false,
      total: 0,
    });
    hoisted.client = {
      listWorkspaceSessionsPage: hoisted.listSessions,
    } as unknown as DaemonClient;
    hoisted.actions.listAutofixPrWatches.mockResolvedValue({
      available: true,
      root: '/repo',
      watches: [],
    });
    hoisted.actions.listScheduledTasks.mockResolvedValue([]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      links: [],
      partial: false,
    });
    hoisted.actions.changePrLifecycle.mockResolvedValue(undefined);
    hoisted.actions.listChannelEvents.mockResolvedValue([]);
    hoisted.actions.getPrWatchDiagnostics.mockResolvedValue(null);
    hoisted.actions.workspaceGitHubPullRequests.mockResolvedValue({
      available: false,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  });

  async function renderDialog(
    ctx: AutofixPrContextValue,
    props: Partial<Parameters<typeof AutofixPrWatchesDialog>[0]> = {},
    language: 'en' | 'zh-CN' = 'en',
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language={language}>
          <AutofixPrContext.Provider value={ctx}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={vi.fn()}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={[makeWorkspace('w1', '/repo', true)]}
              onError={vi.fn()}
              {...props}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
  }

  function expandFirstRow() {
    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-compact-toggle"]',
    );
    expect(toggle).not.toBeNull();
    act(() => toggle!.click());
  }

  it('marks ownership unknown instead of external when listScheduledTasks fails', async () => {
    hoisted.actions.listScheduledTasks.mockRejectedValue(
      new Error('tasks backend unavailable'),
    );
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [makeWatch()] }],
    ]);
    await renderDialog(makeCtx(lists));

    const banner = container.querySelector(
      '[data-testid="autofix-pr-tasks-error"]',
    );
    expect(banner?.textContent).toContain('1 workspace(s)');
    expect(banner?.getAttribute('role')).toBe('alert');

    expandFirstRow();
    expect(
      container.querySelector('[data-testid="autofix-pr-owner-unknown"]')
        ?.textContent,
    ).toContain('could not be verified');
    expect(container.textContent).not.toContain('outside this Web Shell');
    const buttons = Array.from(container.querySelectorAll('button')).map(
      (button) => button.textContent,
    );
    expect(buttons).not.toContain('Stop watch');
    expect(buttons).not.toContain('Open session');
  });

  it('retains prior scheduled tasks on transient failure and clears the warning after recovery', async () => {
    const verifyTask = makeTask({
      id: 'verify-1',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 77,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks
      .mockResolvedValueOnce([verifyTask])
      .mockRejectedValueOnce(new Error('temporary timeout'))
      .mockResolvedValueOnce([]);

    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    const ctx = makeCtx(lists);
    await renderDialog(ctx);
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-tasks-error"]'),
    ).toBeNull();

    // Trigger refresh -> fails scheduled tasks transiently.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-refresh-button"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="autofix-pr-tasks-error"]'),
    ).not.toBeNull();
    // Retained snapshot keeps the verify control visible.
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();

    // Next refresh recovers with an empty task list and clears the error
    // banner, replacing the retained snapshot instead of merging it.
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-refresh-button"]',
        )!
        .click();
    });
    expect(
      container.querySelector('[data-testid="autofix-pr-tasks-error"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();
  });

  it('propagates scheduled-task failure across linked worktrees sharing one clone, while isolating other clones', async () => {
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => {
        if (wsId === 'wt2') throw new Error('wt2 tasks failed');
        return [];
      },
    );
    const sharedWatch = makeWatch({ pr: 12, checkedRecently: true });
    const otherWatch = makeWatch({
      pr: 99,
      url: 'https://github.com/o/r/pull/99',
      checkedRecently: true,
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [sharedWatch] }],
      ['wt2', { available: true, root: '/clone-a', watches: [sharedWatch] }],
      ['cloneB', { available: true, root: '/clone-b', watches: [otherWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('wt1', '/clone-a', true),
        makeWorkspace('wt2', '/clone-a-wt2'),
        makeWorkspace('cloneB', '/clone-b'),
      ],
    });

    const rows = Array.from(
      container.querySelectorAll<HTMLElement>(
        '[data-testid="watch-compact-row"]',
      ),
    );
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      act(() =>
        row
          .querySelector<HTMLButtonElement>(
            '[data-testid="watch-compact-toggle"]',
          )!
          .click(),
      );
    }
    const sharedRow = rows.find(
      (row) => row.getAttribute('data-pr-key') === 'github.com/o/r#12',
    )!;
    const otherRow = rows.find(
      (row) => row.getAttribute('data-pr-key') === 'github.com/o/r#99',
    )!;
    expect(
      sharedRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(
      otherRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).toBeNull();
    expect(otherRow.textContent).toContain('outside this Web Shell');
  });

  it('reloads watches, fleet, diagnostics, and scheduled tasks together on manual refresh', async () => {
    const refresh = vi.fn().mockResolvedValue({ ok: false, error: 'timeout' });
    const reloadFleet = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    await renderDialog(
      makeCtx(lists, {
        refresh,
        fleet: makeFleet({ reloadFleet }),
      }),
    );

    const taskCallsBefore =
      hoisted.actions.listScheduledTasks.mock.calls.length;
    const diagCallsBefore =
      hoisted.actions.getPrWatchDiagnostics.mock.calls.length;

    await act(async () => {
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-refresh-button"]',
        )!
        .click();
    });

    expect(refresh).toHaveBeenCalledOnce();
    expect(reloadFleet).toHaveBeenCalledOnce();
    expect(
      hoisted.actions.listScheduledTasks.mock.calls.length,
    ).toBeGreaterThan(taskCallsBefore);
    expect(
      hoisted.actions.getPrWatchDiagnostics.mock.calls.length,
    ).toBeGreaterThan(diagCallsBefore);
  });

  it('reactively updates catalog-only cards when the session catalog receives new pages and opens their session', async () => {
    const onOpenSession = vi.fn();
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), { onOpenSession });

    expect(
      container.querySelector('[data-pr-key="github.com/o/r#55"]'),
    ).toBeNull();

    const summary: DaemonSessionSummary = {
      sessionId: 'sess-catalog-55',
      displayName: 'Fix PR #55',
      workspaceCwd: '/repo',
      prs: [
        {
          number: 55,
          url: 'https://github.com/o/r/pull/55',
          state: 'open',
        },
      ],
    };
    hoisted.listSessions.mockResolvedValueOnce({
      sessions: [summary],
      hasMore: false,
      total: 1,
    });
    await act(async () => {
      await loadSessionCatalogOnce(
        hoisted.client,
        {
          routeKind: 'legacy',
          workspaceCwd: '/repo',
          options: { pageSize: 1000, archiveState: 'active' },
        },
        { fresh: true },
      );
    });

    const card = container.querySelector<HTMLElement>(
      '[data-pr-key="github.com/o/r#55"]',
    );
    expect(card).not.toBeNull();
    act(() =>
      card!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-compact-toggle"]',
        )!
        .click(),
    );
    const openBtn = card!.querySelector<HTMLButtonElement>(
      '[data-testid="watch-catalog-open-session"]',
    );
    expect(openBtn).not.toBeNull();
    act(() => openBtn!.click());
    expect(onOpenSession).toHaveBeenCalledWith('sess-catalog-55', '/repo');
  });

  it('resets the watch status filter and hides the redundant second filter row when a fleet decision filter is active', async () => {
    hoisted.listSessions.mockResolvedValueOnce({
      sessions: [
        {
          sessionId: 'sess-unwatched',
          displayName: 'Unwatched PR #30',
          workspaceCwd: '/repo',
          prs: [
            {
              number: 30,
              url: 'https://github.com/o/r/pull/30',
              state: 'open',
            },
          ],
        },
      ],
      hasMore: false,
      total: 1,
    });
    await loadSessionCatalogOnce(
      hoisted.client,
      {
        routeKind: 'legacy',
        workspaceCwd: '/repo',
        options: { pageSize: 1000, archiveState: 'active' },
      },
      { fresh: true },
    );
    const endedWatch = makeWatch({
      pr: 12,
      ended: { at: NOW, reason: 'done' },
    });
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [endedWatch] }],
    ]);
    await renderDialog(makeCtx(lists));

    // In 'all' decision filter, second row is shown and Finished can be selected.
    const finishedBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Finished 1',
    );
    expect(finishedBtn).toBeDefined();
    act(() => finishedBtn!.click());
    expect(
      container.querySelector('[data-pr-key="github.com/o/r#30"]'),
    ).toBeNull();

    // Selecting Unwatched in the top bar resets the lower filter and hides the redundant row.
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-unwatched"]',
        )!
        .click(),
    );
    expect(
      container.querySelector('[data-pr-key="github.com/o/r#30"]'),
    ).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.startsWith('Finished '),
      ),
    ).toBeUndefined();
  });

  it('merges matching verify lifecycle controls into the PR card and formats multi-workspace labels for standalone verify tasks', async () => {
    const onOpenSession = vi.fn();
    const verifyMatched = makeTask({
      id: 'verify-12',
      sessionId: 'sess-verify-12',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 12,
        state: 'active',
        revision: 'r1',
      },
    });
    const verifyStandalone = makeTask({
      id: 'verify-88',
      sessionId: 'sess-verify-88',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 88,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) =>
        wsId === 'w2' ? [verifyStandalone] : [verifyMatched],
    );
    hoisted.actions.listPrLinks.mockImplementation(async (cwd: string) => ({
      links:
        cwd === '/Users/dev/alpha'
          ? [
              {
                kind: 'verify' as const,
                sessionId: 'sess-verify-12',
                url: 'https://github.com/o/r/pull/12',
              },
            ]
          : [],
      partial: false,
    }));

    const lists = new Map<string, DaemonAutofixPrWatchList>([
      [
        '',
        { available: true, root: '/Users/dev/alpha', watches: [makeWatch()] },
      ],
      ['w2', { available: true, root: '/Users/dev/beta', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      onOpenSession,
      workspaces: [
        makeWorkspace('w1', '/Users/dev/alpha', true),
        makeWorkspace('w2', '/Users/dev/beta'),
      ],
    });

    // PR #88 has no card -> standalone card with friendly workspace label (not raw cwd) + Open session.
    const standalone = container.querySelectorAll(
      '[data-testid="pr-verify-lifecycle-standalone"]',
    );
    expect(standalone).toHaveLength(1);
    expect(standalone[0]!.textContent).toContain('beta');
    expect(standalone[0]!.textContent).not.toContain('/Users/dev/beta');

    const standaloneOpenBtn = Array.from(
      standalone[0]!.querySelectorAll('button'),
    ).find((b) => b.textContent === 'Open session');
    expect(standaloneOpenBtn).toBeDefined();
    act(() => standaloneOpenBtn!.click());
    expect(onOpenSession).toHaveBeenCalledWith(
      'sess-verify-88',
      '/Users/dev/beta',
    );

    // PR #12 has a matching watch card -> verify control is merged inline inside its expanded details.
    expandFirstRow();
    const inline = container.querySelector(
      '[data-testid="pr-verify-lifecycle-inline"]',
    );
    expect(inline).not.toBeNull();
    expect(inline!.textContent).toContain('verify-12');
    const inlineOpenBtn = Array.from(inline!.querySelectorAll('button')).find(
      (b) => b.textContent === 'Open session',
    );
    expect(inlineOpenBtn).toBeDefined();
    expect(inlineOpenBtn!.getAttribute('aria-label')).toBe(
      'Open session verify-12',
    );
    act(() => inlineOpenBtn!.click());
    expect(onOpenSession).toHaveBeenCalledWith(
      'sess-verify-12',
      '/Users/dev/alpha',
    );
  });

  it('keeps ambiguous multi-host verify tasks standalone instead of attaching to the wrong host', () => {
    expect(stripHostFromCanonicalPrKey('github.com/O/R#7')).toBe('o/r#7');
    expect(stripHostFromCanonicalPrKey('o/r#7')).toBeNull();
    const base = {
      key: ':s1:t1',
      repoPrKey: 'o/r#7',
      task: makeTask({
        id: 't1',
        lifecycle: {
          role: 'verify',
          repo: 'o/r',
          pr: 7,
          state: 'active',
          revision: 'r1',
        },
      }),
    };
    const both = new Set(['github.com/o/r#7', 'ghe.corp/o/r#7']);
    // Without a confirmed host, never attach even when one host's card is
    // rendered or the search needle hides it.
    const ambiguous = partitionVerifyLifecycleItems(
      [base],
      new Set(['ghe.corp/o/r#7']),
      'ghe.corp',
    );
    expect(ambiguous.byCardKey.size).toBe(0);
    expect(ambiguous.standalone).toHaveLength(0);
    const unfiltered = partitionVerifyLifecycleItems([base], both, '');
    expect(unfiltered.byCardKey.size).toBe(0);
    expect(unfiltered.standalone).toHaveLength(1);
    const singleHost = partitionVerifyLifecycleItems(
      [
        {
          ...base,
          key: ':s2:t2',
          repoPrKey: 'o/unique#8',
          task: makeTask({
            id: 't2',
            lifecycle: {
              role: 'verify',
              repo: 'o/unique',
              pr: 8,
              state: 'active',
              revision: 'r1',
            },
          }),
        },
      ],
      new Set(['github.com/o/unique#8']),
      '',
    );
    expect(singleHost.byCardKey.size).toBe(0);
    expect(singleHost.standalone).toHaveLength(1);
    // A confirmed full PR key only attaches to that exact host's card.
    const confirmed = { ...base, fullPrKey: 'github.com/o/r#7' };
    const filteredOther = partitionVerifyLifecycleItems(
      [confirmed],
      new Set(['ghe.corp/o/r#7']),
      '',
    );
    expect(filteredOther.byCardKey.size).toBe(0);
    expect(filteredOther.standalone).toHaveLength(1);
    const exact = partitionVerifyLifecycleItems([confirmed], both, '');
    expect(exact.byCardKey.get('github.com/o/r#7')).toHaveLength(1);
    expect(exact.standalone).toHaveLength(0);
  });

  it('renders loading and non-git unavailable states distinctly from the normal empty state', async () => {
    // 1. Initial loading state (loaded: false)
    await renderDialog(
      makeCtx(new Map(), { loaded: false, lastSyncedAt: null }),
    );
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).not.toBeNull();
    expect(
      Array.from(container.querySelectorAll('[role="status"]')).filter(
        (element) => element.textContent === 'Loading watch list…',
      ),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]')
        ?.textContent,
    ).toBe('Preparing watch data…');
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();

    // 2. Pending /pr-links while watches loaded still shows loading instead of blank.
    let resolveLinks!: (value: { links: []; partial: false }) => void;
    hoisted.actions.listPrLinks.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLinks = resolve;
        }),
    );
    await renderDialog(
      makeCtx(
        new Map([['', { available: true, root: '/repo', watches: [] }]]),
        {
          loaded: true,
        },
      ),
    );
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).not.toBeNull();
    await act(async () => {
      resolveLinks({ links: [], partial: false });
    });

    // 3. Confirmed non-Git workspace, even when pr-links/channel history is partial.
    hoisted.actions.listPrLinks.mockResolvedValueOnce({
      links: [],
      partial: true,
    });
    const nonGitLists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: false, reason: 'not-a-repository', watches: [] }],
    ]);
    await renderDialog(makeCtx(nonGitLists, { loaded: true }));
    const unavailable = container.querySelector(
      '[data-testid="autofix-pr-unavailable-message"]',
    );
    expect(unavailable?.textContent).toContain(
      watchReliability.en.unavailableNotGit,
    );
    expect(unavailable?.closest('[role="status"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();

    // 4. Unavailable without a confirmed non-repository reason (old daemon or
    // batch response) reports a generic read failure, still hiding add-watch.
    const unknownLists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: false, watches: [] }],
    ]);
    await renderDialog(makeCtx(unknownLists, { loaded: true }));
    const generic = container.querySelector(
      '[data-testid="autofix-pr-unavailable-message"]',
    );
    expect(generic?.textContent).toContain(watchReliability.en.unavailable);
    expect(generic?.textContent).not.toContain(
      watchReliability.en.unavailableNotGit,
    );
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();
  });

  it('uses consistent zh-CN terminology ("监视") across PR Watches, transcript, tool, event-inbox, and settings strings', () => {
    const samples = [
      zhSample('autofixPrWatches.title'),
      zhSample('autofixPrWatches.description'),
      zhSample('prLinks.verify'),
      zhSample('autofixPrWatches.health.watching'),
      zhSample('autofixPrWatches.health.stalled'),
      zhSample('autofixPrWatches.health.degraded'),
      ...Object.values(watchRefresh['zh-CN']),
      ...Object.values(watchDiagnostics['zh-CN']),
      ...Object.values(watchReliability['zh-CN']),
      ...collectMessageStrings(AUTOFIX_PR_TOOL_MESSAGES['zh-CN']),
      ...collectMessageStrings(WATCH_FIX_ROUND_MESSAGES['zh-CN']),
      ...collectMessageStrings(WATCH_FLEET_MESSAGES_ZH),
      ...collectMessageStrings(EVENT_INBOX_MESSAGES_ZH),
      ...collectMessageStrings(SETTINGS_MESSAGES_ZH),
      ...collectMessageStrings(getAutofixPrSettingsMessages('zh-CN')),
    ];
    for (const text of samples) {
      expect(text).not.toContain('看守');
      expect(text).not.toContain('监听');
      expect(text).not.toContain('監聽');
    }
    const traditionalSamples = [
      ...Object.values(watchRefresh['zh-TW']),
      ...Object.values(watchDiagnostics['zh-TW']),
      ...Object.values(watchReliability['zh-TW']),
      ...collectMessageStrings(AUTOFIX_PR_TOOL_MESSAGES['zh-TW']),
      ...collectMessageStrings(WATCH_FIX_ROUND_MESSAGES['zh-TW']),
      ...collectMessageStrings(WATCH_FLEET_MESSAGES_ZH_TW),
      ...collectMessageStrings(EVENT_INBOX_MESSAGES_ZH_TW),
      ...collectMessageStrings(getAutofixPrSettingsMessages('zh-TW')),
      ...collectMessageStrings(WORKSPACE_PRS_S2_MESSAGES_ZH_TW),
    ];
    for (const text of traditionalSamples) {
      expect(text).not.toContain('看守');
      expect(text).not.toContain('監聽');
      expect(text).not.toContain('監看');
    }
    expect(watchDiagnostics['zh-CN'].summaryPrefix).toBe('监视诊断：');
    expect(watchRefresh['zh-CN'].refreshAria).toBe('刷新 PR 监视列表');
    expect(watchReliability['zh-TW'].tasksLoadFailed).toContain('定時任務');
    expect(watchReliability['zh-TW'].ownerUnknown).toContain('定時任務');
    expect(watchReliability['zh-TW'].ownerPending).toContain('定時任務');
  });

  it('rejects a missing zh-CN sample key instead of scanning the string "undefined"', () => {
    expect(() => zhSample('autofixPrWatches.missingKey')).toThrow();
  });
});
