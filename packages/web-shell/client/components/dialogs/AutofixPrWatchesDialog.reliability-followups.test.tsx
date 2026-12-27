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
  state: 'active' | 'paused' | 'closed' | 'merged' = 'active',
): DaemonScheduledTask {
  return makeTask({
    id,
    sessionId,
    prompt: 'verify',
    enabled: state === 'active',
    lifecycle: {
      role: 'verify',
      repo: 'o/r',
      pr,
      state,
      revision: 'r1',
    },
  });
}

describe('AutofixPrWatchesDialog reliability follow-ups', () => {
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

  it('keeps merged and closed disabled verify tasks controllable for unlinking without resume', async () => {
    hoisted.actions.listScheduledTasks.mockResolvedValue([
      verifyTask('verify-merged', 'sess-merged', 201, 'merged'),
      verifyTask('verify-closed', 'sess-closed', 202, 'closed'),
    ]);
    await renderDialog(
      makeCtx(new Map([['', { available: true, root: '/repo', watches: [] }]])),
    );
    const controls = container.querySelectorAll(
      '[data-testid="pr-verify-lifecycle-standalone"]',
    );
    expect(controls).toHaveLength(2);
    expect(
      container.querySelector('[data-testid="autofix-pr-empty-message"]'),
    ).toBeNull();
    for (const card of controls) {
      const labels = buttonLabels(card as HTMLElement);
      expect(labels).toContain('Disable and unlink');
      expect(labels).not.toContain('Resume task');
      expect(labels).not.toContain('Pause task');
    }
  });

  it('keeps an unlinked verify task standalone when another host card exists and the verify link is pending or fails', async () => {
    let rejectLinks!: (error: Error) => void;
    const pending = new Promise<{ links: never[]; partial: false }>(
      (_, reject) => {
        rejectLinks = reject;
      },
    );
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) =>
        wsId === undefined ? [verifyTask('verify-github', 'sess-vg', 12)] : [],
    );
    hoisted.actions.listPrLinks.mockImplementation((cwd: string) =>
      cwd === '/alpha'
        ? pending
        : Promise.resolve({ links: [], partial: false }),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [] }],
      ['w2', { available: true, root: '/beta', watches: [corpWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    const corpRow = row('ghe.corp/o/r#12');
    expand(corpRow);
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(buttonLabels(corpRow)).not.toContain('Disable and unlink');
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();

    await act(async () => {
      rejectLinks(new Error('pr-links failed'));
      await Promise.resolve();
    });
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(buttonLabels(corpRow)).not.toContain('Disable and unlink');
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();
  });

  it('merges a verify task into its confirmed host after the verify link arrives late', async () => {
    let resolveLinks!: (value: {
      links: Array<{ kind: 'verify'; sessionId: string; url: string }>;
      partial: false;
    }) => void;
    const pending = new Promise<{
      links: Array<{ kind: 'verify'; sessionId: string; url: string }>;
      partial: false;
    }>((resolve) => {
      resolveLinks = resolve;
    });
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) =>
        wsId === undefined ? [verifyTask('verify-github', 'sess-vg', 12)] : [],
    );
    hoisted.actions.listPrLinks.mockImplementation((cwd: string) =>
      cwd === '/alpha'
        ? pending
        : Promise.resolve({ links: [], partial: false }),
    );
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [] }],
      ['w2', { available: true, root: '/beta', watches: [corpWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    const corpRow = row('ghe.corp/o/r#12');
    expand(corpRow);
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).not.toBeNull();

    await act(async () => {
      resolveLinks({
        links: [
          {
            kind: 'verify',
            sessionId: 'sess-vg',
            url: 'https://github.com/o/r/pull/12',
          },
        ],
        partial: false,
      });
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();
    const githubRow = row('github.com/o/r#12');
    expand(githubRow);
    expect(
      githubRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]')
        ?.textContent,
    ).toContain('verify-github');
    expect(
      corpRow.querySelector('[data-testid="pr-verify-lifecycle-inline"]'),
    ).toBeNull();
  });

  it('re-reads scheduled tasks after an explicit refresh behind an in-flight poll', async () => {
    let resolveStale!: (items: DaemonScheduledTask[]) => void;
    const stalePoll = new Promise<DaemonScheduledTask[]>((resolve) => {
      resolveStale = resolve;
    });
    const active = verifyTask('verify-active', 'sess-a', 61, 'active');
    const paused = verifyTask('verify-active', 'sess-a', 61, 'paused');
    let wsTaskCalls = 0;
    hoisted.actions.listScheduledTasks.mockImplementation((wsId?: string) => {
      if (wsId !== 'w2') return Promise.resolve([]);
      wsTaskCalls += 1;
      if (wsTaskCalls === 1) return Promise.resolve([active]);
      if (wsTaskCalls === 2) return stalePoll;
      return Promise.resolve([paused]);
    });
    const makeLists = () =>
      new Map<string, DaemonAutofixPrWatchList>([
        ['', { available: true, root: '/alpha', watches: [] }],
        ['w2', { available: true, root: '/beta', watches: [] }],
      ]);
    const workspaces = [
      makeWorkspace('w1', '/alpha', true),
      makeWorkspace('w2', '/beta'),
    ];
    await renderDialog(makeCtx(makeLists()), { workspaces });
    expect(buttonLabels(container)).toContain('Pause task');

    // Poll refresh with a new lists map keeps the delayed w2 read in flight.
    await renderDialog(makeCtx(makeLists()), { workspaces });
    expect(wsTaskCalls).toBe(2);
    const pauseBtn = Array.from(container.querySelectorAll('button')).find(
      (b) => b.textContent === 'Pause task',
    );
    expect(pauseBtn).toBeDefined();
    await act(async () => {
      pauseBtn!.click();
      await Promise.resolve();
    });
    expect(hoisted.actions.changePrLifecycle).toHaveBeenCalledWith(
      active,
      'pause',
      'w2',
    );

    // The stale poll returns the pre-pause state; a follow-up read must run.
    await act(async () => {
      resolveStale([active]);
      await Promise.resolve();
    });
    expect(wsTaskCalls).toBe(3);
    expect(buttonLabels(container)).toContain('Resume task');
    expect(buttonLabels(container)).not.toContain('Pause task');
  });

  it('drops an old workspace task response after switching workspaces away and back', async () => {
    let resolveFirstA!: (items: DaemonScheduledTask[]) => void;
    const firstA = new Promise<DaemonScheduledTask[]>((resolve) => {
      resolveFirstA = resolve;
    });
    const oldVerify = verifyTask('verify-old', 'sess-old', 71, 'active');
    let aCalls = 0;
    hoisted.actions.listScheduledTasks.mockImplementation((wsId?: string) => {
      if (wsId !== undefined) return Promise.resolve([]);
      aCalls += 1;
      if (aCalls === 1) return firstA;
      return Promise.resolve([]);
    });
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [] }],
    ]);
    const wsA = makeWorkspace('w1', '/alpha', true);
    const wsB = makeWorkspace('w2', '/beta');
    await renderDialog(makeCtx(lists), { workspaces: [wsA] });
    await renderDialog(makeCtx(lists), { workspaces: [wsA, wsB] });
    await renderDialog(makeCtx(lists), { workspaces: [wsA] });
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();

    await act(async () => {
      resolveFirstA([oldVerify]);
      await Promise.resolve();
    });
    expect(
      container.querySelector('[data-testid="pr-verify-lifecycle-standalone"]'),
    ).toBeNull();
    expect(buttonLabels(container)).not.toContain('Pause task');
  });

  it('keeps the non-Git unavailable state and hidden create entry while PR links refresh is pending', async () => {
    let resolveLinks!: (value: { links: []; partial: false }) => void;
    hoisted.actions.listPrLinks
      .mockResolvedValueOnce({ links: [], partial: false })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveLinks = resolve;
          }),
      );
    const makeLists = () =>
      new Map<string, DaemonAutofixPrWatchList>([
        ['', { available: false, reason: 'not-a-repository', watches: [] }],
      ]);
    await renderDialog(makeCtx(makeLists()));
    expect(
      container.querySelector('[data-testid="autofix-pr-unavailable-message"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();

    // Refreshing lists triggers a new /pr-links request that stays pending.
    await renderDialog(makeCtx(makeLists()));
    expect(
      container.querySelector('[data-testid="autofix-pr-unavailable-message"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-loading"]'),
    ).toBeNull();

    await act(async () => {
      resolveLinks({ links: [], partial: false });
    });
    expect(
      container.querySelector('[data-testid="autofix-pr-unavailable-message"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-pr-add-watch"]'),
    ).toBeNull();
  });

  it('sends verify lifecycle stop to the non-primary workspace that owns the task', async () => {
    const verifyW2 = verifyTask('verify-w2', 'sess-v2', 12, 'active');
    const corpWatch = makeWatch({
      host: 'ghe.corp',
      url: 'https://ghe.corp/o/r/pull/12',
      session: 'sess-corp',
    });
    hoisted.actions.listScheduledTasks.mockImplementation(
      async (wsId?: string) => (wsId === 'w2' ? [verifyW2] : []),
    );
    hoisted.actions.listPrLinks.mockImplementation(async (cwd: string) => ({
      links:
        cwd === '/beta'
          ? [
              {
                kind: 'verify' as const,
                sessionId: 'sess-v2',
                url: 'https://ghe.corp/o/r/pull/12',
              },
            ]
          : [],
      partial: false,
    }));
    const lists = new Map<string, DaemonAutofixPrWatchList>([
      ['', { available: true, root: '/alpha', watches: [] }],
      ['w2', { available: true, root: '/beta', watches: [corpWatch] }],
    ]);
    await renderDialog(makeCtx(lists), {
      workspaces: [
        makeWorkspace('w1', '/alpha', true),
        makeWorkspace('w2', '/beta'),
      ],
    });
    const corpRow = row('ghe.corp/o/r#12');
    expand(corpRow);
    const inline = corpRow.querySelector(
      '[data-testid="pr-verify-lifecycle-inline"]',
    );
    expect(inline).not.toBeNull();
    const unlink = Array.from(inline!.querySelectorAll('button')).find(
      (button) => button.textContent === 'Disable and unlink',
    )!;
    await act(async () => unlink.click());
    expect(hoisted.actions.changePrLifecycle).toHaveBeenCalledWith(
      verifyW2,
      'stop',
      'w2',
    );
  });
});
