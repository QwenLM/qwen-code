// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonAutofixPrWatch } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { actions, workspaceClient } = vi.hoisted(() => ({
  actions: {
    listAutofixPrWatches: vi.fn(),
    listAutofixPrWatchesBatch: vi.fn(),
    listScheduledTasks: vi.fn(),
    listPrLinks: vi.fn(),
    changePrLifecycle: vi.fn(),
  },
  workspaceClient: {
    workspaceJsonRequest: vi.fn(),
    workspaceByCwd: () => ({
      workspaceGitHubPullRequests: vi.fn().mockResolvedValue({
        v: 1,
        workspaceCwd: '/repo',
        available: true,
        pullRequests: [],
      }),
    }),
  },
}));

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspaceActions: () => actions,
  useWorkspace: () => ({ client: workspaceClient }),
}));

import { I18nProvider } from '../../i18n';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
  type AutofixPrFleetContextValue,
} from '../autofixPr/AutofixPrContext';
import { AutofixPrWatchesDialog } from './AutofixPrWatchesDialog';

const HEAD = 'a'.repeat(40);
let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  vi.clearAllMocks();
});

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function makeFleet(
  over: Partial<AutofixPrFleetContextValue> = {},
): AutofixPrFleetContextValue {
  return {
    preferences: { mode: 'auto', auditOnStart: false },
    setMode: vi.fn(),
    setAuditOnStart: vi.fn(),
    setStrict: vi.fn(),
    snapshot: {
      paused: false,
      running: 0,
      maxConcurrent: 4,
      queued: 0,
      items: [],
      collisionGroups: [
        {
          groupKey: 'g-cascade',
          prKeys: [
            'github.com/acme/widgets#70',
            'github.com/acme/widgets#71',
            'github.com/acme/widgets#72',
          ],
          sharedFiles: ['src/router.ts'],
          activePrKey: null,
        },
      ],
    },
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
    startWatchNonPreemptive: vi.fn().mockResolvedValue({
      ok: true,
      transport: 'rest',
      queued: false,
    }),
    startBatchWatch: vi.fn(async (requests) => ({
      total: requests.length,
      started: requests.length,
      queued: 0,
      degradedCount: 0,
      failed: [],
      results: requests.map((request) => ({
        prKey: `github.com/acme/widgets#${request.prNumber}`,
        prNumber: request.prNumber,
        prUrl: request.prUrl,
        status: 'started' as const,
        queued: false,
        degraded: false,
      })),
    })),
    pauseFleet: vi.fn().mockResolvedValue(undefined),
    resumeFleet: vi.fn().mockResolvedValue(undefined),
    reloadFleet: vi.fn().mockResolvedValue(undefined),
    ...over,
  };
}

function readyActivity() {
  return {
    observedAt: '2026-12-19T00:00:00Z',
    headSha: HEAD,
    isDraft: false,
    reviewDecision: 'approved' as const,
    checks: 'passing' as const,
    unresolvedReviewThreads: 0,
    mergeable: 'mergeable' as const,
    mergeStateStatus: 'clean' as const,
  };
}

function readyLink(pr: number) {
  return {
    url: `https://github.com/acme/widgets/pull/${pr}`,
    sessionId: `sess-${pr}`,
    kind: 'binding' as const,
    role: 'fix' as const,
    cwd: '/repo',
    activity: readyActivity(),
  };
}

function watch(pr: number, active: boolean): DaemonAutofixPrWatch {
  return {
    pr,
    repo: 'acme/widgets',
    host: 'github.com',
    url: `https://github.com/acme/widgets/pull/${pr}`,
    headRefName: `feat/${pr}`,
    session: `sess-${pr}`,
    preparedAt: null,
    lastCheck: null,
    lastRound: null,
    stopped: null,
    ended: null,
    worktreeExists: true,
    fix: null,
    ...(active ? { health: 'watching' } : {}),
    checkedRecently: active,
    pushes: 0,
    maxPushes: 5,
    needsHuman: [],
    headSha: HEAD,
    watch: active
      ? {
          every: 60,
          reply: false,
          resolve: false,
          instructions: '',
          task: 'task-72',
        }
      : null,
  };
}

async function openCascadeDone(
  options: {
    watchedSibling?: boolean;
    secondRoot?: string;
    paused?: boolean;
    strictUnavailable?: boolean;
  } = {},
) {
  actions.listScheduledTasks.mockResolvedValue([]);
  actions.listPrLinks.mockResolvedValue({
    partial: false,
    links: [
      readyLink(70),
      readyLink(71),
      {
        url: 'https://github.com/acme/widgets/pull/72',
        sessionId: 'sess-72',
        kind: 'binding' as const,
        role: 'fix' as const,
        cwd: '/repo',
      },
    ],
  });
  const watches =
    options.watchedSibling || options.secondRoot
      ? [watch(72, Boolean(options.watchedSibling))]
      : [];
  const lists = new Map([['', { available: true, root: '/repo', watches }]]);
  const cwdByKey = new Map([['', '/repo']]);
  if (options.secondRoot) {
    lists.set('other', { available: true, root: options.secondRoot, watches });
    cwdByKey.set('other', '/other');
  }
  workspaceClient.workspaceJsonRequest.mockImplementation(
    async (_ws: string, route: string) => {
      if (route.includes('/merge-info')) {
        const num = Number(route.match(/\/prs\/(\d+)\//)?.[1] ?? 0);
        return {
          prNumber: num,
          title: `PR #${num}`,
          state: 'open',
          isDraft: false,
          headSha: HEAD,
          headRefName: `feat/${num}`,
          baseRefName: 'main',
          mergeable: num === 71 ? 'conflicting' : 'mergeable',
          mergeStateStatus: 'clean',
          allowedMergeMethods: ['squash', 'merge', 'rebase'],
          autoMergeAllowed: true,
          autoMergeRequest: null,
        };
      }
      return {
        merged: true,
        method: 'squash',
        sha: 'merged-sha',
        message: 'Merged',
      };
    },
  );
  const fleet = makeFleet();
  if (options.paused) fleet.snapshot!.paused = true;
  if (options.strictUnavailable) {
    fleet.preferences.strict = true;
    fleet.snapshot!.strictSupported = false;
  }
  const ctx: AutofixPrContextValue = {
    watchIndex: indexAutofixPrWatches(lists, cwdByKey),
    lists,
    error: null,
    loaded: true,
    reload: vi.fn().mockResolvedValue(undefined),
    canStartInWorkspace: () => true,
    startInNewSession: vi.fn().mockResolvedValue(undefined),
    startInSession: vi.fn().mockResolvedValue(undefined),
    openWatch: vi.fn().mockResolvedValue(undefined),
    fleet,
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language="en">
        <AutofixPrContext.Provider value={ctx}>
          <AutofixPrWatchesDialog
            onRunPrompt={vi.fn()}
            onOpenSession={vi.fn()}
            onStartWatch={vi.fn()}
            defaultWorkspaceCwd="/repo"
            workspaces={Array.from(cwdByKey, ([key, cwd]) => ({
              id: key || 'ws-main',
              cwd,
              primary: !key,
              trusted: true,
              kind: 'ordinary' as const,
            }))}
            onError={vi.fn()}
          />
        </AutofixPrContext.Provider>
      </I18nProvider>,
    );
  });
  await flush();
  await clickIn(container!, 'watch-fleet-filter-ready_to_merge');
  await clickIn(container!, 'watch-fleet-batch-merge');
  await clickIn(document.body, 'batch-merge-confirm');
  await flush();
  return { fleet, ctx };
}

async function clickIn(scope: ParentNode, testId: string) {
  act(() => {
    scope
      .querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)!
      .click();
  });
  await flush();
}

describe('AutofixPrWatchesDialog cascade follow-up', () => {
  it('refreshes the fleet and records locally started cascade siblings once', async () => {
    const { fleet, ctx } = await openCascadeDone();
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-card"]'),
    ).not.toBeNull();
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-watch"]')
        ?.textContent,
    ).toContain('(2)');

    vi.mocked(ctx.reload).mockClear();
    vi.mocked(fleet.reloadFleet).mockClear();
    await clickIn(document.body, 'batch-merge-cascade-refresh');
    expect(ctx.reload).toHaveBeenCalledTimes(1);
    expect(fleet.reloadFleet).toHaveBeenCalledTimes(1);

    await clickIn(document.body, 'batch-merge-cascade-watch');
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests.map((request) => request.prNumber)).toEqual([71, 72]);

    // recordStarted -> markLocallyStarted removes started siblings from the watch action.
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-watch"]'),
    ).toBeNull();
  });

  it.each([
    ['/other', [71]],
    ['/repo', [71, 72]],
  ] as const)(
    'respects clone ownership for a second checkout rooted at %s',
    async (secondRoot, expected) => {
      const { fleet } = await openCascadeDone({ secondRoot });
      expect(
        document.body.querySelector(
          '[data-testid="batch-merge-cascade-sibling-72"]',
        ),
      ).not.toBeNull();
      const button = document.body.querySelector(
        '[data-testid="batch-merge-cascade-watch"]',
      );
      const label = button?.textContent;
      await clickIn(document.body, 'batch-merge-cascade-watch');
      expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
      const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
      expect(requests.map((request) => request.prNumber)).toEqual(expected);
      expect(label).toContain(`(${expected.length})`);
    },
  );

  it.each([{ paused: true }, { strictUnavailable: true }])(
    'keeps refresh but offers no watch starts when the fleet cannot start: %o',
    async (options) => {
      const { fleet } = await openCascadeDone(options);
      expect(
        document.body.querySelector(
          '[data-testid="batch-merge-cascade-refresh"]',
        ),
      ).not.toBeNull();
      expect(
        document.body.querySelector(
          '[data-testid="batch-merge-cascade-watch"]',
        ),
      ).toBeNull();
      expect(fleet.startBatchWatch).not.toHaveBeenCalled();
    },
  );

  it('excludes an actively watched cascade sibling from the count and startBatchWatch payload', async () => {
    const { fleet } = await openCascadeDone({ watchedSibling: true });
    expect(
      document.body.querySelector('[data-testid="batch-merge-cascade-card"]'),
    ).not.toBeNull();
    const watchButton = document.body.querySelector(
      '[data-testid="batch-merge-cascade-watch"]',
    );
    expect(watchButton?.textContent).toContain('(1)');

    await clickIn(document.body, 'batch-merge-cascade-watch');
    expect(fleet.startBatchWatch).toHaveBeenCalledTimes(1);
    const requests = vi.mocked(fleet.startBatchWatch).mock.calls[0]![0];
    expect(requests.map((request) => request.prNumber)).toEqual([71]);
  });
});
