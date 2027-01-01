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
import { loadSessionCatalogOnce } from '../../session-catalog/session-catalog-store';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
  type AutofixPrFleetContextValue,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';

const NOW = '2026-12-26T00:00:00Z';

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

describe('AutofixPrWatchesDialog reliability regressions', () => {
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
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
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

  function expand(element: HTMLElement) {
    if (!element.querySelector('[data-testid="watch-compact-details"]')) {
      act(() =>
        element
          .querySelector<HTMLButtonElement>(
            '[data-testid="watch-compact-toggle"]',
          )!
          .click(),
      );
    }
  }

  function row(prKey: string): HTMLElement {
    return container.querySelector<HTMLElement>(`[data-pr-key="${prKey}"]`)!;
  }

  function buttonLabels(element: HTMLElement): Array<string | null> {
    return Array.from(element.querySelectorAll('button')).map(
      (button) => button.textContent,
    );
  }

  it('withholds cleanup actions for a closed watch when scheduled tasks fail', async () => {
    hoisted.actions.listScheduledTasks.mockRejectedValue(
      new Error('tasks down'),
    );
    const closed = makeWatch({ stopped: 'closed', checkedRecently: false });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [closed] }],
    ]);
    await renderDialog(makeCtx(lists));
    expand(row('github.com/o/r#12'));
    expect(
      row('github.com/o/r#12').querySelector(
        '[data-testid="autofix-pr-owner-unknown"]',
      ),
    ).not.toBeNull();
    const labels = buttonLabels(container);
    for (const label of [
      'Stop watch',
      'Clean up',
      'Restart watch',
      'Resume watch',
    ]) {
      expect(labels).not.toContain(label);
    }
  });

  it('commits workspace task failures independently, reuses in-flight reads across polls, and guards the first unresolved read', async () => {
    let rejectSecond!: (error: Error) => void;
    const secondRead = new Promise<never>((_, reject) => {
      rejectSecond = reject;
    });
    hoisted.actions.listScheduledTasks.mockImplementation((wsId?: string) =>
      wsId === 'w2' ? secondRead : Promise.reject(new Error('primary 500')),
    );
    const primaryWatch = makeWatch({ checkedRecently: false });
    const secondWatch = makeWatch({
      pr: 21,
      url: 'https://github.com/o/r/pull/21',
      session: 'sess-2',
      checkedRecently: false,
    });
    const makeLists = () =>
      new Map<string, DaemonAutofixPrWatchList>([
        ['', { available: true, root: '/alpha', watches: [primaryWatch] }],
        ['w2', { available: true, root: '/beta', watches: [secondWatch] }],
      ]);
    const workspaces = [
      makeWorkspace('w1', '/alpha', true),
      makeWorkspace('w2', '/beta'),
    ];
    await renderDialog(makeCtx(makeLists()), { workspaces });

    const banner = () =>
      container.querySelector('[data-testid="autofix-pr-tasks-error"]');
    expect(banner()?.textContent).toContain('1 workspace(s)');

    const primaryRow = row('github.com/o/r#12');
    expand(primaryRow);
    expect(
      primaryRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(buttonLabels(primaryRow)).not.toContain('Stop watch');

    const secondRow = row('github.com/o/r#21');
    expand(secondRow);
    // Not yet failed, so no error hint — but ownership is still unconfirmed
    // until the clone's first task read settles.
    expect(
      secondRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).toBeNull();
    expect(buttonLabels(secondRow)).not.toContain('Stop watch');

    // A polling refresh with a new lists map must not discard the slow read.
    await renderDialog(makeCtx(makeLists()), { workspaces });
    const secondCalls = hoisted.actions.listScheduledTasks.mock.calls.filter(
      ([wsId]) => wsId === 'w2',
    );
    expect(secondCalls).toHaveLength(1);

    await act(async () => {
      rejectSecond(new Error('second 500'));
    });
    expect(banner()?.textContent).toContain('2 workspace(s)');
    const settledSecond = row('github.com/o/r#21');
    expand(settledSecond);
    expect(
      settledSecond.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(buttonLabels(settledSecond)).not.toContain('Stop watch');
  });

  it('retries a workspace after a synchronous listScheduledTasks throw', async () => {
    let calls = 0;
    hoisted.actions.listScheduledTasks.mockImplementation(() => {
      calls += 1;
      if (calls === 1) throw new Error('sync fail');
      return Promise.resolve([]);
    });
    const makeLists = () =>
      new Map<string, DaemonAutofixPrWatchList>([
        ['', { available: true, root: '/repo', watches: [makeWatch()] }],
      ]);
    await renderDialog(makeCtx(makeLists()));
    expect(
      container.querySelector('[data-testid="autofix-pr-tasks-error"]'),
    ).not.toBeNull();

    await renderDialog(makeCtx(makeLists()));
    expect(hoisted.actions.listScheduledTasks.mock.calls.length).toBe(2);
    expect(
      container.querySelector('[data-testid="autofix-pr-tasks-error"]'),
    ).toBeNull();
  });

  it('keeps the initial loading placeholder instead of an empty state while task reads are pending', async () => {
    let resolveTasks!: (items: DaemonScheduledTask[]) => void;
    const tasksRead = new Promise<DaemonScheduledTask[]>((resolve) => {
      resolveTasks = resolve;
    });
    hoisted.actions.listScheduledTasks.mockImplementation(() => tasksRead);
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists));
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();

    await act(async () => {
      resolveTasks([]);
    });
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).not.toBeNull();
  });

  it('shows the non-git unavailable state without the loading placeholder while task reads are pending', async () => {
    hoisted.actions.listScheduledTasks.mockImplementation(
      () => new Promise<DaemonScheduledTask[]>(() => undefined),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: false, reason: 'not-a-repository', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists));
    expect(
      container.querySelector('[data-testid="autofix-pr-unavailable-message"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).toBeNull();
  });

  it('never attaches a verify task to another host after filtering, and unlinks it only from its own PR card', async () => {
    const publicWatch = makeWatch({ session: 'sess-public' });
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    const verifyPublic = makeTask({
      id: 'verify-pub',
      sessionId: 'sess-verify-pub',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 12,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === undefined ? [verifyPublic] : []),
    );
    hoisted.actions.listPrLinks.mockImplementation(async (cwd: string) => ({
      links:
        cwd === '/alpha'
          ? [
              {
                kind: 'verify' as const,
                sessionId: 'sess-verify-pub',
                url: 'https://github.com/o/r/pull/12',
              },
            ]
          : [],
      partial: false,
    }));
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-public', watches: [publicWatch] }],
      ['w2', { available: true, root: '/clone-corp', watches: [corpWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    const setSearch = (value: string) => {
      const input = container.querySelector<HTMLInputElement>(
        'input[type="search"]',
      )!;
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    expand(row('github.com/o/r#12'));
    expect(
      row('github.com/o/r#12').querySelector(
        '[data-testid="pr-verify-lifecycle-inline"]',
      )?.textContent,
    ).toContain('verify-pub');
    expect(
      row('ghe.corp/o/r#12').querySelector(
        '[data-testid="pr-verify-lifecycle-inline"]',
      ),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();

    // Give the enterprise card a catalog title so a search shows only it.
    hoisted.listSessions.mockResolvedValueOnce({
      sessions: [
        {
          sessionId: 'sess-corp',
          displayName: 'ghe.corp enterprise rollout',
          workspaceCwd: '/beta',
        },
      ],
      hasMore: false,
      total: 1,
    });
    await act(async () => {
      await loadSessionCatalogOnce(
        hoisted.client,
        {
          routeKind: 'legacy',
          workspaceCwd: '/beta',
          options: { pageSize: 1000, archiveState: 'active' },
        },
        { fresh: true },
      );
    });
    setSearch('ghe.corp');
    expect(
      container.querySelector('[data-pr-key="github.com/o/r#12"]'),
    ).toBeNull();
    const corpRow = row('ghe.corp/o/r#12');
    expand(corpRow);
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(buttonLabels(corpRow)).not.toContain('Disable and unlink');
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();

    setSearch('o/r#12');
    const publicRow = row('github.com/o/r#12');
    expand(publicRow);
    const inline = publicRow.querySelector(
      '[data-testid="pr-verify-lifecycle-inline"]',
    )!;
    const unlink = Array.from(inline.querySelectorAll('button')).find(
      (button) => button.textContent === 'Disable and unlink',
    )!;
    await act(async () => unlink.click());
    expect(hoisted.actions.changePrLifecycle).toHaveBeenCalledWith(
      verifyPublic,
      'stop',
      undefined,
    );
    expect(
      row('ghe.corp/o/r#12').querySelector(
        '[data-testid="pr-verify-lifecycle-inline"]',
      ),
    ).toBeNull();
  });

  it('keeps unresolved-host verify tasks off another host card when the search needle hides the other host', async () => {
    const publicWatch = makeWatch({ session: 'sess-public' });
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    const verifyPublic = makeTask({
      id: 'verify-pub',
      sessionId: 'sess-verify-pub',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 12,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === undefined ? [verifyPublic] : []),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-public', watches: [publicWatch] }],
      ['w2', { available: true, root: '/clone-corp', watches: [corpWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    hoisted.listSessions.mockResolvedValueOnce({
      sessions: [
        {
          sessionId: 'sess-corp',
          displayName: 'ghe.corp enterprise rollout',
          workspaceCwd: '/beta',
        },
      ],
      hasMore: false,
      total: 1,
    });
    await act(async () => {
      await loadSessionCatalogOnce(
        hoisted.client,
        {
          routeKind: 'legacy',
          workspaceCwd: '/beta',
          options: { pageSize: 1000, archiveState: 'active' },
        },
        { fresh: true },
      );
    });
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'ghe.corp');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-pr-key="github.com/o/r#12"]'),
    ).toBeNull();
    const corpRow = row('ghe.corp/o/r#12');
    expand(corpRow);
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();
    expect(buttonLabels(corpRow)).not.toContain('Disable and unlink');
  });

  it('keeps the non-Git unavailable explanation visible even when a PR-link card renders', async () => {
    hoisted.actions.listPrLinks.mockResolvedValueOnce({
      links: [
        {
          kind: 'binding' as const,
          sessionId: 'sess-1',
          url: 'https://github.com/o/r/pull/9',
        },
      ],
      partial: false,
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: false, reason: 'not-a-repository', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists));
    expect(
      container.querySelector('[data-pr-key="github.com/o/r#9"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-unavailable-message"]')
        ?.textContent,
    ).toContain('not a Git repository');
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();
  });

  it('keeps standalone verify controls reachable under decision filters and workspace-label or role search', async () => {
    const verify = makeTask({
      id: 'verify-88',
      sessionId: 'sess-88',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/other',
        pr: 88,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === 'w2' ? [verify] : []),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [makeWatch()] }],
      ['w2', { available: true, root: '/beta', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/Users/dev/alpha', true),
        makeWorkspace('w2', '/Users/dev/beta'),
      ],
    });
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-unwatched"]',
        )!
        .click(),
    );
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
    act(() =>
      container
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-all"]',
        )!
        .click(),
    );
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    const setSearch = (value: string) => {
      act(() => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    setSearch('beta');
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
    setSearch('verify');
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
  });

  it('keeps hand-disabled active verify tasks visible for unlinking without active controls', async () => {
    const disabled = makeTask({
      id: 'verify-off',
      sessionId: 'sess-off',
      prompt: 'verify',
      enabled: false,
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 88,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockResolvedValue([disabled]);
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists));
    const card = container.querySelector(
      '[data-testid="pr-verify-lifecycle-standalone"]',
    );
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('Disabled');
    expect(buttonLabels(card as HTMLElement)).toContain('Disable and unlink');
    expect(buttonLabels(card as HTMLElement)).not.toContain('Pause task');
    expect(buttonLabels(card as HTMLElement)).not.toContain('Resume task');
    expect(
      Array.from(card!.querySelectorAll('button')).find(
        (button) => button.textContent === 'Open session',
      )?.disabled,
    ).toBe(true);
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();
  });

  it('recognizes a sibling task as owner when its listing failed and hides the external-owner label', async () => {
    const watch = makeWatch();
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === 'w2' ? [makeTask()] : []),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [watch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/clone-a', true),
        makeWorkspace('w2', '/clone-a-wt'),
      ],
    });
    const rowElement = row('github.com/o/r#12');
    expand(rowElement);
    expect(
      rowElement.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).toBeNull();
    expect(rowElement.textContent).not.toContain('outside this Web Shell');
    expect(buttonLabels(rowElement)).toContain('Stop watch');
  });

  it('marks ownership unknown when a sibling listing is missing and its task read fails', async () => {
    const watch = makeWatch();
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => {
        if (wsId === 'w2') throw new Error('w2 tasks failed');
        return [];
      },
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [watch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/clone-a', true),
        makeWorkspace('w2', '/clone-a-wt'),
      ],
    });
    const rowElement = row('github.com/o/r#12');
    expand(rowElement);
    expect(
      rowElement.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(rowElement.textContent).not.toContain('outside this Web Shell');
    expect(buttonLabels(rowElement)).not.toContain('Stop watch');
  });

  it('suppresses manual recovery copy when ownership is unknown for a stalled watch', async () => {
    hoisted.actions.listScheduledTasks.mockRejectedValue(
      new Error('tasks down'),
    );
    const stalled = makeWatch({
      health: 'stalled',
      checkedRecently: false,
      session: 'sess-missing',
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [stalled] }],
    ]);
    await renderDialog(makeCtx(lists));
    const rowElement = row('github.com/o/r#12');
    expand(rowElement);
    expect(
      rowElement.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(rowElement.textContent).not.toContain('Cannot resume here');
  });

  it('drops retained scheduled-task snapshot when workspace actions identity changes', async () => {
    const verify = makeTask({
      id: 'verify-1',
      sessionId: 'sess-v1',
      prompt: 'verify',
      lifecycle: {
        role: 'verify',
        repo: 'o/r',
        pr: 77,
        state: 'active',
        revision: 'r1',
      },
    });
    hoisted.actions.listScheduledTasks.mockResolvedValueOnce([verify]);
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists));
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();

    const previousActions = hoisted.actions;
    const nextListScheduledTasks = vi.fn(
      () => new Promise<DaemonScheduledTask[]>(() => undefined),
    );
    hoisted.actions = {
      ...previousActions,
      listScheduledTasks: nextListScheduledTasks,
    };
    try {
      await renderDialog(makeCtx(lists));
      expect(
        container.querySelector(
          '[data-testid="pr-verify-lifecycle-standalone"]',
        ),
      ).toBeNull();
      expect(nextListScheduledTasks).toHaveBeenCalledTimes(1);
    } finally {
      hoisted.actions = previousActions;
    }
  });
});
