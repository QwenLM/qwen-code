// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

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

function watch(pr: number) {
  return {
    pr,
    repo: 'acme/widgets',
    url: `https://github.com/acme/widgets/pull/${pr}`,
    state: 'open',
    phase: 'watching',
    health: 'watching',
    checkedRecently: true,
    pushes: 0,
    maxPushes: 5,
    needsHuman: [],
    headSha: HEAD,
    watch: { every: 60, reply: false, resolve: false, task: 'task-72' },
  };
}

async function openCascadeDone(options: { watchedSibling?: boolean } = {}) {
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
  const lists = new Map([
    [
      '',
      {
        available: true,
        root: '/repo',
        watches: options.watchedSibling ? [watch(72)] : [],
      },
    ],
  ]);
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
  const ctx: AutofixPrContextValue = {
    watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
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
            workspaces={[
              {
                id: 'ws-main',
                cwd: '/repo',
                primary: true,
                trusted: true,
                kind: 'ordinary',
              },
            ]}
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
