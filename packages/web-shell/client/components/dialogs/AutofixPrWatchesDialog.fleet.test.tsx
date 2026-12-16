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
  for (let i = 0; i < 6; i++) {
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
    snapshot: {
      paused: false,
      running: 1,
      maxConcurrent: 4,
      queued: 1,
      items: [
        {
          prKey: 'github.com/acme/widgets#303',
          prNumber: 303,
          prUrl: 'https://github.com/acme/widgets/pull/303',
          state: 'queued',
          queuePosition: 1,
          autonomous: true,
        },
      ],
    },
    fleetApiAvailable: true,
    fleetMutationAvailable: true,
    directStartAvailable: true,
    pendingPrKeys: new Set(),
    admittedPrKeys: new Set(),
    queuedPrKeys: new Set(['github.com/acme/widgets#303']),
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
      total: 2,
      started: 2,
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

describe('AutofixPrWatchesDialog fleet UX integration', () => {
  it('filters PR cards by Ready to Merge / Needs Human and starts the selected PRs non-preemptively', async () => {
    const lists = new Map([
      [
        '',
        {
          available: true,
          root: '/repo',
          watches: [],
        },
      ],
    ]);
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/acme/widgets/pull/301',
          sessionId: 'sess-301',
          kind: 'binding',
          role: 'fix',
          activity: {
            observedAt: '2026-12-15T00:00:00Z',
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
        {
          url: 'https://github.com/acme/widgets/pull/302',
          sessionId: 'sess-302',
          kind: 'binding',
          role: 'fix',
          activity: {
            observedAt: '2026-12-15T00:00:00Z',
            mergeable: 'conflicting',
            checks: 'failing',
          },
        },
      ],
    });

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

    // Fleet bar reflects Ready to Merge (1), Needs Human (1), Active (1 queued #303), and Running 1/4 · Queued 1.
    const bar = container.querySelector('[data-testid="autofix-pr-fleet-bar"]');
    expect(bar).not.toBeNull();
    expect(
      container.querySelector('[data-testid="watch-fleet-queue-status"]')
        ?.textContent,
    ).toContain('Running 1/4 · Queued 1');
    expect(
      container.querySelector(
        '[data-testid="watch-fleet-filter-ready_to_merge"]',
      )?.textContent,
    ).toContain('1');
    expect(
      container.querySelector('[data-testid="watch-fleet-filter-needs_human"]')
        ?.textContent,
    ).toContain('1');

    const click = (testId: string) =>
      act(() =>
        container!
          .querySelector<HTMLElement>(`[data-testid="${testId}"]`)!
          .click(),
      );
    expect(
      Array.from(container.querySelectorAll('[data-pr-link]'), (row) =>
        row.getAttribute('data-pr-link'),
      ),
    ).toEqual(['github.com/acme/widgets#302', 'github.com/acme/widgets#301']);
    // Filter to Ready to Merge shows only PR #301.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-ready_to_merge"]',
        )!
        .click();
    });
    const readyCards = container.querySelectorAll('[data-pr-link]');
    expect(readyCards).toHaveLength(1);
    expect(readyCards[0]!.getAttribute('data-pr-link')).toBe(
      'github.com/acme/widgets#301',
    );
    click('watch-compact-toggle');
    expect(
      readyCards[0]!.querySelector('[data-fleet-badge="ready-to-merge"]')
        ?.textContent,
    ).toBe('Ready to Merge');

    // Filter to Needs Human shows only conflicting PR #302.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-needs_human"]',
        )!
        .click();
    });
    const humanCards = container.querySelectorAll('[data-pr-link]');
    expect(humanCards).toHaveLength(1);
    expect(humanCards[0]!.getAttribute('data-pr-link')).toBe(
      'github.com/acme/widgets#302',
    );
    click('watch-compact-toggle');
    expect(
      humanCards[0]!.querySelector('[data-fleet-badge="conflict"]')
        ?.textContent,
    ).toBe('Merge conflict');

    const count = container.querySelector(
      '[data-testid="watch-fleet-selection-count"]',
    );
    click('watch-fleet-select-all-input');
    expect(count?.textContent).toBe('1/1 selected');
    click('watch-fleet-filter-all');
    expect(count?.textContent).toBe('1/2 selected');
    click('watch-fleet-select-all-input');
    expect(count?.textContent).toBe('2/2 selected');
    await act(async () =>
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-start-selected"]',
        )!
        .click(),
    );
    expect(fleet.startBatchWatch).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          prNumber: 301,
          sessionId: 'sess-301',
          workspaceCwd: '/repo',
        }),
        expect.objectContaining({
          prNumber: 302,
          sessionId: 'sess-302',
          workspaceCwd: '/repo',
        }),
      ]),
    );

    // Click Pause all invokes fleet.pauseFleet.
    await act(async () => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-pause-resume"]',
        )!
        .click();
      await Promise.resolve();
    });
    expect(fleet.pauseFleet).toHaveBeenCalledOnce();
  });
});
