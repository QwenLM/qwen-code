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
    setStrict: vi.fn(),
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

  it('renders audit badges, filters Auditing PRs, triggers Re-audit, blocks ready_to_merge on findings, and degrades cleanly on legacy daemons', async () => {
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
          url: 'https://github.com/acme/widgets/pull/401',
          sessionId: 'sess-401',
          kind: 'binding',
          role: 'fix',
          activity: {
            observedAt: '2026-12-15T00:00:00Z',
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
            mergeStateStatus: 'clean',
          },
        },
        {
          url: 'https://github.com/acme/widgets/pull/402',
          sessionId: 'sess-402',
          kind: 'binding',
          role: 'fix',
          activity: {
            observedAt: '2026-12-15T00:00:00Z',
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
            mergeStateStatus: 'clean',
          },
        },
      ],
    });

    const openSession = vi.fn();
    const triggerAudit = vi.fn().mockResolvedValue(undefined);
    const makeCtx = (
      fleet: AutofixPrFleetContextValue,
      error: string | null = null,
    ): AutofixPrContextValue => ({
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
      lists,
      error,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn().mockResolvedValue(undefined),
      startInSession: vi.fn().mockResolvedValue(undefined),
      openWatch: vi.fn().mockResolvedValue(undefined),
      fleet,
    });

    const fleet = makeFleet({
      auditMutationAvailable: true,
      pendingAuditPrKeys: new Set(),
      triggerAudit,
      snapshot: {
        paused: false,
        running: 1,
        maxConcurrent: 4,
        queued: 0,
        items: [],
        auditing: [
          {
            prKey: 'github.com/acme/widgets#401',
            prNumber: 401,
            prUrl: 'https://github.com/acme/widgets/pull/401',
            sessionId: 'sess-401',
            workspaceCwd: '/repo',
            phase: 'open_ended',
            targetHeadSha: 'sha-401',
            openEndedCleanRounds: 1,
            requiredCleanRounds: 2,
            totalRounds: 2,
            maxAuditRounds: 6,
            adversarialPassed: false,
            auditSessionId: 'audit-sess-401',
            modelServiceId: 'deepseek-v4.1-flash-1217',
            reasoningEffort: 'max',
            updatedAt: '2026-12-15T01:00:00Z',
          },
        ],
        auditStates: {
          'github.com/acme/widgets#402': {
            prKey: 'github.com/acme/widgets#402',
            prNumber: 402,
            prUrl: 'https://github.com/acme/widgets/pull/402',
            sessionId: 'sess-402',
            workspaceCwd: '/repo',
            phase: 'findings_dispatched',
            targetHeadSha: 'sha-402',
            openEndedCleanRounds: 0,
            requiredCleanRounds: 2,
            totalRounds: 1,
            maxAuditRounds: 6,
            adversarialPassed: false,
            lastFindingsSummary: 'Fix missing guard',
            updatedAt: '2026-12-15T01:05:00Z',
          },
        },
      },
    });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    const trustedWorkspaces = [
      {
        id: 'ws-main',
        cwd: '/repo',
        primary: true,
        trusted: true,
        kind: 'ordinary' as const,
      },
    ];

    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={makeCtx(fleet)}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={openSession}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={trustedWorkspaces}
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();

    // Neither PR #401 (open_ended) nor PR #402 (findings_dispatched) may enter Ready to Merge.
    expect(
      container.querySelector(
        '[data-testid="watch-fleet-filter-ready_to_merge"]',
      )?.textContent,
    ).toContain('0');
    expect(
      container.querySelector('[data-testid="watch-fleet-filter-auditing"]')
        ?.textContent,
    ).toContain('1');

    // Filter to Auditing -> only PR #401 is visible with Open-ended 1/2 badge and model/effort tag.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-auditing"]',
        )!
        .click();
    });
    const auditingCards = container.querySelectorAll('[data-pr-link]');
    expect(auditingCards).toHaveLength(1);
    expect(auditingCards[0]!.getAttribute('data-pr-link')).toBe(
      'github.com/acme/widgets#401',
    );
    expect(
      auditingCards[0]!.querySelector(
        '[data-testid="autofix-audit-phase-badge"]',
      )?.textContent,
    ).toBe('Auditing (Open-ended 1/2)');
    expect(
      auditingCards[0]!.querySelector('[data-testid="autofix-audit-model-tag"]')
        ?.textContent,
    ).toBe('deepseek-v4.1-flash-1217 · max');

    // Clicking Audit session opens the dedicated audit session.
    act(() => {
      auditingCards[0]!
        .querySelector<HTMLButtonElement>(
          '[data-testid="autofix-audit-open-session"]',
        )!
        .click();
    });
    expect(openSession).toHaveBeenCalledWith('audit-sess-401', '/repo');

    // Clicking Re-audit sends explicit workspaceId + workspaceCwd + force: true.
    act(() => {
      auditingCards[0]!
        .querySelector<HTMLButtonElement>(
          '[data-testid="autofix-audit-reaudit-btn"]',
        )!
        .click();
    });
    expect(triggerAudit).toHaveBeenCalledWith({
      sessionId: 'sess-401',
      prKey: 'github.com/acme/widgets#401',
      workspaceId: 'ws-main',
      workspaceCwd: '/repo',
      force: true,
    });

    // Switch back to All and verify PR #402 shows Audit Findings and is not Ready to Merge.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-all"]',
        )!
        .click();
    });
    const card402 = container.querySelector(
      '[data-pr-link="github.com/acme/widgets#402"]',
    );
    expect(
      card402?.querySelector('[data-testid="autofix-audit-phase-badge"]')
        ?.textContent,
    ).toBe('Audit Findings');
    act(() => {
      card402
        ?.querySelector<HTMLButtonElement>(
          '[data-testid="watch-compact-toggle"]',
        )
        ?.click();
    });
    expect(
      card402?.querySelector('[data-fleet-badge="ready-to-merge"]'),
    ).toBeNull();

    // Untrusted workspace fails closed and hides Re-audit.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={makeCtx(fleet)}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={openSession}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={[
                {
                  id: 'ws-main',
                  cwd: '/repo',
                  primary: true,
                  trusted: false,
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
    expect(
      container.querySelector('[data-testid="autofix-audit-reaudit-btn"]'),
    ).toBeNull();

    // Legacy Slice 3 daemon (omits auditing/auditStates even while auditMutationAvailable starts true) hides Re-audit immediately.
    const legacySlice3Fleet = makeFleet({
      auditMutationAvailable: true,
      triggerAudit,
      snapshot: {
        paused: false,
        running: 0,
        maxConcurrent: 4,
        queued: 0,
        items: [],
      },
    });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={makeCtx(legacySlice3Fleet)}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={openSession}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={trustedWorkspaces}
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    expect(
      container.querySelector('[data-testid="autofix-audit-reaudit-btn"]'),
    ).toBeNull();

    // Slice 7 daemon where POST /autofix-pr/fleet/audit returned 501 (auditMutationAvailable: false) also hides Re-audit silently.
    const disabledAuditFleet = makeFleet({
      auditMutationAvailable: false,
      triggerAudit,
      snapshot: {
        paused: false,
        running: 0,
        maxConcurrent: 4,
        queued: 0,
        items: [],
        auditing: [],
        auditStates: {},
      },
    });
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={makeCtx(disabledAuditFleet)}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={openSession}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={trustedWorkspaces}
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    expect(
      container.querySelector('[data-testid="autofix-audit-reaudit-btn"]'),
    ).toBeNull();

    // A failed list refresh hides Re-audit even while the retained audit
    // snapshot still renders its badge.
    act(() => {
      root!.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={makeCtx(fleet, 'reload failed')}>
            <AutofixPrWatchesDialog
              onRunPrompt={vi.fn()}
              onOpenSession={openSession}
              onStartWatch={vi.fn()}
              defaultWorkspaceCwd="/repo"
              workspaces={trustedWorkspaces}
              onError={vi.fn()}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    await flush();
    expect(
      container.querySelector('[data-testid="autofix-audit-phase-badge"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="autofix-audit-reaudit-btn"]'),
    ).toBeNull();
  });

  it('opens confirmation dialog for Ready to Merge single-row merge and batch merge, then refreshes on close', async () => {
    const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const lists = new Map([
      ['', { available: true, root: '/repo', watches: [] }],
    ]);
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [
        {
          url: 'https://github.com/acme/widgets/pull/801',
          sessionId: 'sess-801',
          kind: 'binding',
          role: 'fix',
          cwd: '/repo',
          activity: {
            observedAt: '2026-12-19T00:00:00Z',
            headSha: HEAD,
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
        {
          url: 'https://github.com/acme/widgets/pull/802',
          sessionId: 'sess-802',
          kind: 'binding',
          role: 'fix',
          cwd: '/repo',
          activity: {
            observedAt: '2026-12-19T00:00:00Z',
            headSha: HEAD,
            isDraft: false,
            reviewDecision: 'approved',
            checks: 'passing',
            unresolvedReviewThreads: 0,
            mergeable: 'mergeable',
          },
        },
      ],
    });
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
            mergeable: 'mergeable',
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
    const reload = vi.fn().mockResolvedValue(undefined);
    const ctx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map([['', '/repo']])),
      lists,
      error: null,
      loaded: true,
      reload,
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

    // Row-level Merge button opens single-PR confirmation dialog.
    const rowMergeBtns = container.querySelectorAll<HTMLButtonElement>(
      '[data-testid="watch-fleet-row-merge"]',
    );
    expect(rowMergeBtns.length).toBe(2);
    act(() => rowMergeBtns[0]!.click());
    await flush();
    expect(
      document.body.querySelector(
        '[data-testid="watch-fleet-batch-merge-dialog"]',
      ),
    ).not.toBeNull();
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="batch-merge-cancel"]')!
        .click();
    });
    await flush();

    // Switching to Ready to Merge shows Batch merge (2), and unchecking the last checked row clears targets instead of re-selecting all.
    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-ready_to_merge"]',
        )!
        .click();
    });
    await flush();
    expect(
      container.querySelector('[data-testid="watch-fleet-batch-merge"]')
        ?.textContent,
    ).toContain('Batch merge (2)');

    const readyCheckboxes = container.querySelectorAll<HTMLInputElement>(
      '[data-testid="watch-compact-row"] input[type="checkbox"]',
    );
    expect(readyCheckboxes.length).toBe(2);
    act(() => readyCheckboxes[0]!.click());
    await flush();
    expect(
      container.querySelector('[data-testid="watch-fleet-batch-merge"]')
        ?.textContent,
    ).toContain('Batch merge (1)');
    act(() => readyCheckboxes[0]!.click());
    await flush();
    expect(
      container.querySelector('[data-testid="watch-fleet-batch-merge"]'),
    ).toBeNull();

    // Explicitly selecting both rows enables Batch merge (2) and merges both with repo selector forwarded.
    act(() => {
      readyCheckboxes[0]!.click();
      readyCheckboxes[1]!.click();
    });
    await flush();
    const batchMergeBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="watch-fleet-batch-merge"]',
    );
    expect(batchMergeBtn?.textContent).toContain('Batch merge (2)');
    act(() => batchMergeBtn!.click());
    await flush();

    // Explicit confirmation merges both PRs sequentially with repo selector forwarded.
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>(
          '[data-testid="batch-merge-confirm"]',
        )!
        .click();
    });
    await flush();
    expect(
      workspaceClient.workspaceJsonRequest.mock.calls.some(
        (call) =>
          typeof call[1] === 'string' &&
          call[1].includes('/github/prs/801/merge?repo='),
      ),
    ).toBe(true);
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-801"]')
        ?.getAttribute('data-status'),
    ).toBe('merged');
    expect(
      document.body
        .querySelector('[data-testid="batch-merge-item-802"]')
        ?.getAttribute('data-status'),
    ).toBe('merged');

    reload.mockClear();
    vi.mocked(fleet.reloadFleet).mockClear();
    act(() => {
      document.body
        .querySelector<HTMLButtonElement>('[data-testid="batch-merge-close"]')!
        .click();
    });
    await flush();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(fleet.reloadFleet).toHaveBeenCalledTimes(1);
  });

  it('clears Ready to Merge batch targets when unchecking the last actively-watched (non-watch-selectable) ready row', async () => {
    const HEAD = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const makeReadyWatch = (pr: number) => ({
      pr,
      repo: 'acme/widgets',
      url: `https://github.com/acme/widgets/pull/${pr}`,
      state: 'open',
      phase: 'watching',
      health: 'healthy',
      pushes: 0,
      maxPushes: 5,
      needsHuman: [],
      headSha: HEAD,
    });
    const lists = new Map([
      [
        '',
        {
          available: true,
          root: '/repo',
          watches: [makeReadyWatch(901), makeReadyWatch(902)],
        },
      ],
    ]);
    actions.listScheduledTasks.mockResolvedValue([]);
    actions.listPrLinks.mockResolvedValue({
      partial: false,
      links: [901, 902].map((pr) => ({
        url: `https://github.com/acme/widgets/pull/${pr}`,
        sessionId: `sess-${pr}`,
        kind: 'binding' as const,
        role: 'fix' as const,
        cwd: '/repo',
        activity: {
          observedAt: '2026-12-19T00:00:00Z',
          headSha: HEAD,
          isDraft: false,
          reviewDecision: 'approved' as const,
          checks: 'passing' as const,
          unresolvedReviewThreads: 0,
          mergeable: 'mergeable' as const,
        },
      })),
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

    act(() => {
      container!
        .querySelector<HTMLButtonElement>(
          '[data-testid="watch-fleet-filter-ready_to_merge"]',
        )!
        .click();
    });
    await flush();

    const boxes = container.querySelectorAll<HTMLInputElement>(
      '[data-testid="watch-compact-row"] input[type="checkbox"]',
    );
    expect(boxes.length).toBe(2);
    // Toggle via toggleReadyKey branch (watched rows are not watch-selectable).
    act(() => boxes[0]!.click());
    await flush();
    expect(
      container.querySelector('[data-testid="watch-fleet-batch-merge"]')
        ?.textContent,
    ).toContain('Batch merge (1)');
    act(() => boxes[0]!.click());
    await flush();
    expect(
      container.querySelector('[data-testid="watch-fleet-batch-merge"]'),
    ).toBeNull();
  });
});
