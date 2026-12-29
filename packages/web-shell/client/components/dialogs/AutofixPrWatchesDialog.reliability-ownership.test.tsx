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
): AutofixPrContextValue {
  return {
    lists,
    watchIndex: indexAutofixPrWatches(lists),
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

function verifyTask(
  id: string,
  sessionId: string,
  pr: number,
): DaemonScheduledTask {
  return makeTask({
    id,
    sessionId,
    prompt: 'verify',
    lifecycle: {
      role: 'verify',
      repo: 'o/r',
      pr,
      state: 'active',
      revision: 'r1',
    },
  });
}

describe('AutofixPrWatchesDialog reliability ownership', () => {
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

  it('treats a rootless sibling listing with a pending task read as unresolved ownership', async () => {
    const oldWatch = makeWatch({ checkedRecently: false, lastCheck: null });
    hoisted.actions.listScheduledTasks.mockImplementation((wsId?: string) =>
      wsId === undefined
        ? Promise.resolve([])
        : new Promise<DaemonScheduledTask[]>(() => undefined),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [oldWatch] }],
      ['w2', { available: false, watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/clone-a', true),
        makeWorkspace('w2', '/other'),
      ],
    });
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(
      watchRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).toBeNull();
    const pendingHint = watchRow.querySelector(
      '[data-testid="autofix-pr-owner-pending"]',
    );
    expect(pendingHint).not.toBeNull();
    expect(pendingHint?.textContent).toContain(
      'Checking scheduled tasks to confirm session ownership',
    );
    expect(buttonLabels(watchRow)).not.toContain('Stop watch');
  });

  it('treats a rootless sibling listing with failed tasks as unknown ownership and hides Stop watch', async () => {
    const oldWatch = makeWatch({ checkedRecently: false, lastCheck: null });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => {
        if (wsId === 'w2') throw new Error('w2 tasks failed');
        return [];
      },
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [oldWatch] }],
      ['w2', { available: false, watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/clone-a', true),
        makeWorkspace('w2', '/other'),
      ],
    });
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(
      watchRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(buttonLabels(watchRow)).not.toContain('Stop watch');
  });

  it('accepts a matching task from a rootless sibling listing as the watch owner', async () => {
    const onOpenSession = vi.fn();
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === 'w2' ? [makeTask()] : []),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [makeWatch()] }],
      ['w2', { available: false, watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/clone-a', true),
        makeWorkspace('w2', '/other'),
      ],
      onOpenSession,
    });
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(
      watchRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).toBeNull();
    const openSession = Array.from(watchRow.querySelectorAll('button')).find(
      (button) => button.textContent === 'Open session',
    );
    expect(openSession).toBeDefined();
    act(() => openSession!.click());
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', '/other');
  });

  it('excludes ownership-unknown watches from batch start while keeping unwatched PRs selectable', async () => {
    hoisted.actions.listScheduledTasks.mockRejectedValue(
      new Error('tasks down'),
    );
    const oldWatch = makeWatch({
      watch: null,
      checkedRecently: false,
      lastCheck: null,
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [oldWatch] }],
    ]);
    const fleet = makeFleet({
      snapshot: {
        paused: false,
        running: 0,
        queued: 0,
        maxConcurrent: 2,
        strictSupported: true,
        items: [
          {
            prKey: 'github.com/o/r#13',
            prUrl: 'https://github.com/o/r/pull/13',
            prNumber: 13,
            repo: 'o/r',
            workspaceCwd: '/repo',
          },
        ],
      },
    });
    await renderDialog(makeCtx(lists, { fleet }));
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(
      watchRow.querySelector('[data-testid="autofix-pr-owner-unknown"]'),
    ).not.toBeNull();
    expect(buttonLabels(watchRow)).not.toContain('Restart watch');

    const selectAll = container.querySelector<HTMLInputElement>(
      '[data-testid="watch-fleet-select-all-input"]',
    )!;
    act(() => selectAll.click());
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.textContent).toContain('(1)');
    await act(async () => {
      start.click();
      await Promise.resolve();
    });
    const startBatchWatch = vi.mocked(fleet.startBatchWatch);
    expect(startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = startBatchWatch.mock.calls[0]![0];
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prUrl).toBe('https://github.com/o/r/pull/13');
  });

  it('excludes ownership-pending watches from batch start while keeping unwatched PRs selectable', async () => {
    hoisted.actions.listScheduledTasks.mockImplementation(
      () => new Promise<DaemonScheduledTask[]>(() => undefined),
    );
    const pendingWatch = makeWatch({
      watch: null,
      checkedRecently: false,
      lastCheck: null,
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/repo', watches: [pendingWatch] }],
    ]);
    const fleet = makeFleet({
      snapshot: {
        paused: false,
        running: 0,
        queued: 0,
        maxConcurrent: 2,
        strictSupported: true,
        items: [
          {
            prKey: 'github.com/o/r#13',
            prUrl: 'https://github.com/o/r/pull/13',
            prNumber: 13,
            repo: 'o/r',
            workspaceCwd: '/repo',
          },
        ],
      },
    });
    await renderDialog(makeCtx(lists, { fleet }));
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(
      watchRow.querySelector('[data-testid="autofix-pr-owner-pending"]'),
    ).not.toBeNull();
    expect(buttonLabels(watchRow)).not.toContain('Restart watch');

    const selectAll = container.querySelector<HTMLInputElement>(
      '[data-testid="watch-fleet-select-all-input"]',
    )!;
    act(() => selectAll.click());
    const start = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-start-selected"]',
    )!;
    expect(start.textContent).toContain('(1)');
    await act(async () => {
      start.click();
      await Promise.resolve();
    });
    const startBatchWatch = vi.mocked(fleet.startBatchWatch);
    expect(startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = startBatchWatch.mock.calls[0]![0];
    expect(requests).toHaveLength(1);
    expect(requests[0]!.prUrl).toBe('https://github.com/o/r/pull/13');
  });

  it('does not reuse a previous workspace snapshot after switching away and quickly back', async () => {
    const deferreds: Array<(items: DaemonScheduledTask[]) => void> = [];
    const deferredTask = () =>
      new Promise<DaemonScheduledTask[]>((resolve) => {
        deferreds.push(resolve);
      });
    let aCalls = 0;
    hoisted.actions.listScheduledTasks.mockImplementation((wsId?: string) => {
      if (wsId !== undefined) return deferredTask();
      aCalls += 1;
      return aCalls === 1 ? Promise.resolve([]) : deferredTask();
    });
    const oldWatch = makeWatch({ checkedRecently: false, lastCheck: null });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/clone-a', watches: [oldWatch] }],
    ]);
    const wsA = makeWorkspace('w1', '/clone-a', true);
    const wsB = makeWorkspace('w2', '/clone-b');
    const onRunPrompt = vi.fn();
    const onStartWatch = vi.fn();
    await renderDialog(makeCtx(lists), {
      workspaces: [wsA],
      onRunPrompt,
      onStartWatch,
    });
    await renderDialog(makeCtx(lists), {
      workspaces: [wsA, wsB],
      onRunPrompt,
      onStartWatch,
    });
    await renderDialog(makeCtx(lists), {
      workspaces: [wsA],
      onRunPrompt,
      onStartWatch,
    });
    expect(aCalls).toBe(3);
    const watchRow = row('github.com/o/r#12');
    expand(watchRow);
    expect(buttonLabels(watchRow)).not.toContain('Stop watch');

    const latestResolver = deferreds.at(-1)!;
    await act(async () => {
      latestResolver([makeTask()]);
      await Promise.resolve();
    });
    expect(buttonLabels(watchRow)).toContain('Stop watch');
    const stop = Array.from(watchRow.querySelectorAll('button')).find(
      (button) => button.textContent === 'Stop watch',
    )!;
    await act(async () => {
      stop.click();
      await Promise.resolve();
    });
    expect(onRunPrompt).toHaveBeenCalled();
    expect(onStartWatch).not.toHaveBeenCalled();
  });

  it('keeps a shared-session verify task standalone when its links disagree on host', async () => {
    const verify = verifyTask('verify-shared', 'sess-shared', 12);
    hoisted.actions.listScheduledTasks.mockResolvedValue([verify]);
    hoisted.actions.listPrLinks.mockResolvedValue({
      links: [
        {
          kind: 'verify' as const,
          sessionId: 'sess-shared',
          url: 'https://github.com/o/r/pull/12',
        },
        {
          kind: 'verify' as const,
          sessionId: 'sess-shared',
          url: 'https://ghe.corp/o/r/pull/12',
        },
      ],
      partial: false,
    });
    const publicWatch = makeWatch({ session: 'sess-shared' });
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      [
        '',
        { available: true, root: '/repo', watches: [publicWatch, corpWatch] },
      ],
    ]);
    await renderDialog(makeCtx(lists));
    expect(row('github.com/o/r#12')).not.toBeNull();
    expect(row('ghe.corp/o/r#12')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
    expect(
      container.querySelectorAll('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toHaveLength(0);
  });

  it('ignores a verify link reported by a different workspace than the task owner', async () => {
    const verify = verifyTask('verify-foreign', 'sess-foreign', 12);
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === undefined ? [verify] : []),
    );
    hoisted.actions.listPrLinks.mockImplementation(async (cwd: string) => ({
      links:
        cwd === '/beta'
          ? [
              {
                kind: 'verify' as const,
                sessionId: 'sess-foreign',
                url: 'https://github.com/o/r/pull/12',
              },
            ]
          : [],
      partial: false,
    }));
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [makeWatch()] }],
      ['w2', { available: true, root: '/beta', watches: [] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    const githubRow = row('github.com/o/r#12');
    expand(githubRow);
    expect(
      githubRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
  });
});
