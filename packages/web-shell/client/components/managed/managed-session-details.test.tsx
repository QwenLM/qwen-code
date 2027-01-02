/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// @vitest-environment jsdom

import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import { I18nProvider, useI18n } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { indexAutofixPrWatches } from '../../utils/autofixPrWatches';
import {
  AutofixPrContext,
  type AutofixPrContextValue,
} from '../autofixPr/AutofixPrContext';
import { PrConsoleOpenerContext } from '../SessionPrBadge';
import { SessionDetailsContent } from '../sidebar/SessionDetailsTooltip';
import { ManagedArchivedSessions } from './ManagedArchivedSessions';
import { ManagedSessionActions } from './ManagedSessionActions';
import {
  ManagedSessionDetailsDialog,
  resolveManagedDetailsSession,
} from './ManagedSessionDetailsDialog';
import { ManagedSessionNavigationRow } from './ManagedSessionNavigationRow';
import { ManagedSheetContext } from './ManagedStandaloneSidebar';
import { createJavaManagedAgentProvider } from './java-managed-agent-provider';
import {
  DEFAULT_MANAGED_CAPABILITIES,
  type ManagedAgentProvider,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  buildManagedSessionDeepLink,
  buildManagedSessionDetailsModel,
  formatManagedSessionStatusLabel,
} from './managed-session-details';
import { replaceManagedSessionCatalog } from './managed-sidebar-bridge';
import { useManagedCompletedUnread } from './use-managed-completed-unread';

const SAMPLE_PR: DaemonSessionPrInfo = {
  number: 42,
  url: 'https://github.com/org/repo/pull/42',
  title: 'Parity PR',
  state: 'open',
  isDraft: false,
  owner: 'org',
  repo: 'repo',
  headBranch: 'feat/parity',
};

function makeSession(
  overrides: Partial<ManagedAgentSessionSummary> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId: 'sess-1',
    title: 'Managed Task',
    phase: 'completed',
    lifecycleStatus: 'active',
    lastSequence: 10,
    createdAt: Date.parse('2026-12-20T08:00:00.000Z'),
    admittedAt: Date.parse('2026-12-20T10:00:00.000Z'),
    updatedAt: Date.parse('2026-12-20T10:15:00.000Z'),
    lastTurnStartedAt: Date.parse('2026-12-20T10:00:00.000Z'),
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: {
      ...DEFAULT_MANAGED_CAPABILITIES,
      sessionRename: true,
      sessionClose: true,
      sessionArchive: true,
      sessionDelete: true,
    },
    workspace: { workspaceId: 'ws-1', cwdRelative: 'app' },
    ...overrides,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('managed session details parity', () => {
  let container: HTMLDivElement;
  let portal: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    vi.spyOn(window, 'matchMedia').mockImplementation(
      (query) =>
        ({
          matches: false,
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        }) as unknown as MediaQueryList,
    );
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    portal.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('maps WebShellSession turn retry and summary metrics in java-managed-agent-provider and respects lastSequence on same-updatedAt catalog merges', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(
      jsonResponse({
        data: [
          {
            sessionId: 'sess-retrying',
            title: 'Retrying',
            agentId: 'qwen-code',
            status: 'ACTIVE',
            createdAt: 1_766_217_600_000,
            updatedAt: 1_766_221_200_000,
            lastSequence: 5,
            activeTurn: {
              turnId: 'turn-1',
              sessionId: 'sess-retrying',
              status: 'accepted',
              submittedAt: 1_766_220_000_000,
              retryCount: 2,
              retryAfter: 1_766_221_230_000,
              errorCode: 'upstream_503',
            },
            queuedMessageCount: 3,
            hasRunningBackgroundTasks: true,
            childSessionCount: 4,
            capabilities: {
              sessionClose: true,
              sessionArchive: true,
              sessionUnarchive: false,
              sessionDelete: true,
            },
          },
          {
            sessionId: 'sess-empty',
            title: 'Fresh',
            agentId: 'qwen-code',
            status: 'ACTIVE',
            createdAt: 1_766_217_600_000,
            updatedAt: 1_766_217_600_000,
            lastSequence: 0,
            capabilities: {
              sessionClose: true,
              sessionArchive: true,
              sessionUnarchive: false,
              sessionDelete: true,
            },
          },
        ],
        hasMore: false,
      }),
    );

    const provider = createJavaManagedAgentProvider({
      baseUrl: 'http://managed.test',
      fetch: fetchImpl,
    });
    const { sessions: list } = await provider.listSessions({
      clientId: 'client-1',
    });
    const retrying = list.find((s) => s.sessionId === 'sess-retrying')!;
    const fresh = list.find((s) => s.sessionId === 'sess-empty')!;

    expect(retrying.lastTurnStartedAt).toBe(1_766_220_000_000);
    expect(retrying.retryStatus).toEqual({
      attempt: 2,
      maxRetries: 0,
      delayMs: 0,
      retryAt: 1_766_221_230_000,
    });
    expect(retrying.queuedMessageCount).toBe(3);
    expect(retrying.hasRunningBackgroundTasks).toBe(true);
    expect(retrying.childSessionCount).toBe(4);

    expect(fresh.lastTurnStartedAt).toBeUndefined();
    expect(fresh.retryStatus).toBeUndefined();
    expect(fresh.queuedMessageCount).toBeUndefined();
    expect(fresh.hasRunningBackgroundTasks).toBeUndefined();
    expect(fresh.childSessionCount).toBeUndefined();

    // Same updatedAt + same lastSequence: refreshes summary metrics and clears recovered retryStatus.
    const previousSame = makeSession({
      sessionId: 'sess-1',
      updatedAt: 500,
      lastSequence: 10,
      phase: 'agent_running',
      retryStatus: { attempt: 1, maxRetries: 0, delayMs: 0, retryAt: 1000 },
      queuedMessageCount: undefined,
    });
    const incomingSame = makeSession({
      sessionId: 'sess-1',
      updatedAt: 500,
      lastSequence: 10,
      phase: 'agent_running',
      retryStatus: undefined,
      queuedMessageCount: 2,
      hasRunningBackgroundTasks: true,
      childSessionCount: 1,
    });
    const mergedSame = replaceManagedSessionCatalog(
      [previousSame],
      [incomingSame],
    )[0]!;
    expect(mergedSame.queuedMessageCount).toBe(2);
    expect(mergedSame.hasRunningBackgroundTasks).toBe(true);
    expect(mergedSame.childSessionCount).toBe(1);
    expect(mergedSame.retryStatus).toBeUndefined();

    // Same updatedAt + lower lastSequence (stale poll): must NOT clobber newer prs/metrics.
    const newerLocal = makeSession({
      sessionId: 'sess-seq',
      updatedAt: 500,
      lastSequence: 12,
      prs: [SAMPLE_PR],
      queuedMessageCount: 2,
    });
    const stalePoll = makeSession({
      sessionId: 'sess-seq',
      updatedAt: 500,
      lastSequence: 10,
      prs: undefined,
      queuedMessageCount: undefined,
      pendingApproval: true,
    });
    const keptNewer = replaceManagedSessionCatalog(
      [newerLocal],
      [stalePoll],
    )[0]!;
    expect(keptNewer.prs).toEqual([SAMPLE_PR]);
    expect(keptNewer.queuedMessageCount).toBe(2);
    expect(keptNewer.pendingApproval).toBe(true);

    // Same updatedAt + higher lastSequence (new turn admitted): adopts incoming phase/turn cleanly.
    const oldCompleted = makeSession({
      sessionId: 'sess-new-turn',
      updatedAt: 500,
      lastSequence: 10,
      phase: 'completed',
    });
    const newTurnStarted = makeSession({
      sessionId: 'sess-new-turn',
      updatedAt: 500,
      lastSequence: 11,
      phase: 'admitted',
      lastTurnStartedAt: 999_000,
      retryStatus: {
        attempt: 1,
        maxRetries: 0,
        delayMs: 0,
        retryAt: 1_000_000,
      },
    });
    const adopted = replaceManagedSessionCatalog(
      [oldCompleted],
      [newTurnStarted],
    )[0]!;
    expect(adopted.phase).toBe('admitted');
    expect(adopted.lastTurnStartedAt).toBe(999_000);
    expect(adopted.retryStatus?.attempt).toBe(1);
  });

  it('counts the running turn as a pending prompt, like Local sessions', () => {
    const model = (
      phase: ManagedAgentSessionSummary['phase'],
      queued?: number,
    ) =>
      buildManagedSessionDetailsModel({
        session: makeSession({ phase, queuedMessageCount: queued }),
        label: 'Task',
        folder: undefined,
        statusLabel: 'Running',
      });
    expect(model('agent_running', 2).session.pendingPromptCount).toBe(3);
    expect(model('agent_running').session.pendingPromptCount).toBe(1);
    expect(model('completed', 1).session.pendingPromptCount).toBe(1);
    expect(model('completed').session.pendingPromptCount).toBeUndefined();
  });

  it('builds details model with non-active lifecycle guards, zero-timestamp fallback, archiving i18n, and hardened deep links', async () => {
    const base = makeSession({
      prs: [SAMPLE_PR],
      queuedMessageCount: 2,
      hasRunningBackgroundTasks: true,
      childSessionCount: 3,
      pendingApproval: true,
    });
    const model = buildManagedSessionDetailsModel({
      session: base,
      label: base.title,
      folder: 'Workspace / app',
      statusLabel: 'Completed',
      onRefreshPrs: vi.fn(),
    });
    expect(model.session.recencyAt).toBe('2026-12-20T10:00:00.000Z');
    expect(model.session.lastUserPromptAt).toBe('2026-12-20T10:00:00.000Z');
    // Local counts admitted-but-unfinished prompts; a completed session only
    // shows the queued tail.
    expect(model.session.pendingPromptCount).toBe(2);
    expect(model.session.hasRunningBackgroundTasks).toBe(true);
    expect(model.session.isWaitingForPermission).toBe(true);
    expect(model.session.prs).toEqual([SAMPLE_PR]);
    expect(model.childSessionCount).toBe(3);
    expect(model.statusLabel).toBeUndefined();
    expect(model.onRefreshPr).toBeTypeOf('function');

    // Non-active lifecycle (archived / closed / archiving) preserves its lifecycle label
    // even if stale background/approval flags linger, and omits 1970 fallback when timestamps are 0.
    const archivedWithStaleFlags = buildManagedSessionDetailsModel({
      session: makeSession({
        lifecycleStatus: 'archived',
        updatedAt: Date.parse('2026-12-21T12:00:00.000Z'),
        hasRunningBackgroundTasks: true,
        pendingApproval: true,
        queuedMessageCount: 2,
      }),
      label: 'Old',
      statusLabel: 'Archived · read only',
      completedUnread: true,
    });
    expect(archivedWithStaleFlags.session.isArchived).toBe(true);
    expect(archivedWithStaleFlags.session.archivedAt).toBe(
      '2026-12-21T12:00:00.000Z',
    );
    expect(archivedWithStaleFlags.statusLabel).toBe('Archived · read only');
    expect(
      archivedWithStaleFlags.session.hasRunningBackgroundTasks,
    ).toBeUndefined();
    expect(
      archivedWithStaleFlags.session.isWaitingForPermission,
    ).toBeUndefined();
    expect(archivedWithStaleFlags.session.pendingPromptCount).toBeUndefined();
    expect(archivedWithStaleFlags.completedUnread).toBe(false);

    const zeroTime = buildManagedSessionDetailsModel({
      session: makeSession({
        createdAt: 0,
        updatedAt: 0,
        lastTurnStartedAt: undefined,
      }),
      label: 'Zero',
      statusLabel: 'Created',
    });
    expect(zeroTime.time).toBe('');

    // Verify archiving status label translates cleanly (no raw key fallback) and retryStatus.compact handles 0/NaN.
    let archivingLabel = '';
    let retryZero = '';
    let retryNaN = '';
    function I18nProbe() {
      const { t } = useI18n();
      archivingLabel = formatManagedSessionStatusLabel(
        makeSession({ lifecycleStatus: 'archiving' }),
        t,
      );
      retryZero = t('retryStatus.compact', { attempt: 0, maxRetries: 0 });
      retryNaN = t('retryStatus.compact', {
        attempt: Number.NaN,
        maxRetries: 0,
      });
      return null;
    }
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <I18nProbe />
        </I18nProvider>,
      );
    });
    expect(archivingLabel).toBe('Archiving');
    expect(retryZero).toBe('Retrying');
    expect(retryNaN).toBe('Retrying');

    // Deep link security: strips userinfo, token, non-chat pathname, local session path,
    // whitelists managedProvider, and rejects javascript:/file:/?daemon=.
    expect(
      buildManagedSessionDeepLink(
        'sess-99',
        'https://user:secret@host.example/session/local-123?token=tok&managedProvider=java#frag',
      ),
    ).toBe(
      'https://host.example/?managed=1&managedProvider=java&managedSession=sess-99',
    );
    expect(
      buildManagedSessionDeepLink(
        'sess-99',
        'https://host.example/settings?managedProvider=evil',
      ),
    ).toBe('https://host.example/?managed=1&managedSession=sess-99');
    // A shell mounted under a sub-path keeps its base so the copied link lands
    // on the same deployment instead of the host root.
    expect(
      buildManagedSessionDeepLink(
        'sess-99',
        'https://host.example/app/session/local-123?managedProvider=java',
      ),
    ).toBe(
      'https://host.example/app/?managed=1&managedProvider=java&managedSession=sess-99',
    );
    expect(
      buildManagedSessionDeepLink('sess-99', 'https://host.example/app/'),
    ).toBe('https://host.example/app/?managed=1&managedSession=sess-99');
    expect(
      buildManagedSessionDeepLink(
        'sess-99',
        'https://host.example/?daemon=remote',
      ),
    ).toBeUndefined();
    expect(
      buildManagedSessionDeepLink('sess-99', 'javascript:alert(1)'),
    ).toBeUndefined();
    expect(
      buildManagedSessionDeepLink('sess-99', 'file:///tmp/index.html'),
    ).toBeUndefined();
  });

  it('tracks completedUnread with scope isolation and clears on select or non-active lifecycle', async () => {
    let latestUnread: ReadonlySet<string> = new Set();
    function Harness({
      sessions,
      activeId,
      scopeKey,
    }: {
      sessions: ManagedAgentSessionSummary[];
      activeId?: string;
      scopeKey?: string;
    }) {
      latestUnread = useManagedCompletedUnread(sessions, activeId, scopeKey);
      return null;
    }

    root = createRoot(container);
    const running = makeSession({ sessionId: 's-bg', phase: 'agent_running' });
    await act(async () => {
      root?.render(
        <Harness sessions={[running]} activeId="s-other" scopeKey="java:c1" />,
      );
    });
    expect(latestUnread.has('s-bg')).toBe(false);

    const completed = makeSession({ sessionId: 's-bg', phase: 'completed' });
    await act(async () => {
      root?.render(
        <Harness
          sessions={[completed]}
          activeId="s-other"
          scopeKey="java:c1"
        />,
      );
    });
    expect(latestUnread.has('s-bg')).toBe(true);

    // Closing a completed unread session clears its unread state.
    const closed = makeSession({
      sessionId: 's-bg',
      phase: 'completed',
      lifecycleStatus: 'closed',
    });
    await act(async () => {
      root?.render(
        <Harness sessions={[closed]} activeId="s-other" scopeKey="java:c1" />,
      );
    });
    expect(latestUnread.has('s-bg')).toBe(false);

    // Re-trigger unread and verify switching provider/client scope clears it.
    await act(async () => {
      root?.render(
        <Harness sessions={[running]} activeId="s-other" scopeKey="java:c1" />,
      );
    });
    await act(async () => {
      root?.render(
        <Harness
          sessions={[completed]}
          activeId="s-other"
          scopeKey="java:c1"
        />,
      );
    });
    expect(latestUnread.has('s-bg')).toBe(true);
    await act(async () => {
      root?.render(
        <Harness
          sessions={[completed]}
          activeId="s-other"
          scopeKey="java:c2"
        />,
      );
    });
    expect(latestUnread.size).toBe(0);
  });

  it('distinguishes disablePrActions from readOnly under real AutofixPrContext (with positive control) and renders all parity fields in ManagedSessionNavigationRow', async () => {
    vi.useFakeTimers();
    const onRefreshPrs = vi.fn().mockResolvedValue(undefined);
    const lists = new Map([
      [
        '/repo',
        {
          available: true,
          watches: [
            {
              pr: 42,
              repo: 'org/repo',
              host: 'github.com',
              url: SAMPLE_PR.url,
              headRefName: 'feat/parity',
              headSha: 'a'.repeat(40),
              pushes: 1,
              maxPushes: 10,
              session: 'watch-session',
              preparedAt: null,
              lastCheck: null,
              checkedRecently: true,
              lastRound: null,
              stopped: null,
              watch: {
                every: 2,
                reply: true,
                instructions: '',
                task: 'feedc0ffee12',
              },
              ended: null,
              needsHuman: [],
              worktreeExists: true,
              fix: null,
            },
          ],
        },
      ],
    ]);
    const autofixCtx: AutofixPrContextValue = {
      watchIndex: indexAutofixPrWatches(lists, new Map()),
      lists,
      error: null,
      loaded: true,
      reload: vi.fn().mockResolvedValue(undefined),
      canStartInWorkspace: () => true,
      startInNewSession: vi.fn(),
      startInSession: vi.fn(),
      openWatch: vi.fn(),
      openPrLinks: vi.fn(),
    };
    const openConsole = vi.fn();
    const session = makeSession({
      phase: 'agent_running',
      prs: [SAMPLE_PR],
      queuedMessageCount: 2,
      hasRunningBackgroundTasks: true,
      childSessionCount: 3,
      retryStatus: {
        attempt: 2,
        maxRetries: 0,
        delayMs: 0,
        retryAt: Date.now() + 5000,
      },
    });

    root = createRoot(container);
    // Positive control: without disablePrActions / readOnly, AutofixPrActionButton renders.
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={autofixCtx}>
            <SessionDetailsContent
              session={{
                sessionId: 'local-ctrl',
                workspaceCwd: '/repo',
                recencyAt: '2026-12-20T10:00:00.000Z',
                prs: [SAMPLE_PR],
              }}
              label="Control"
              time="10:15"
              completedUnread={false}
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    expect(
      container.querySelector('[data-testid="autofix-pr-action"]'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Latest turn started');

    // Managed row with disablePrActions keeps Latest turn started & Refresh PR,
    // while suppressing local Autofix / Watch / PR Console controls.
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <AutofixPrContext.Provider value={autofixCtx}>
              <PrConsoleOpenerContext.Provider value={openConsole}>
                <ManagedSessionNavigationRow
                  session={session}
                  active={false}
                  workspaceLabel="Repo"
                  onRefreshPrs={onRefreshPrs}
                  onSelect={vi.fn()}
                />
              </PrConsoleOpenerContext.Provider>
            </AutofixPrContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const row = container.querySelector<HTMLElement>('[role="button"]')!;
    await act(async () => {
      row.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });

    const popover = portal.querySelector('[role="dialog"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain('Latest turn started');
    expect(popover?.textContent).toContain('3 pending prompts');
    expect(popover?.textContent).toContain('Retrying (#2)');
    // The raw diagnostic code must not leak into user-facing copy.
    expect(popover?.textContent).not.toContain('upstream_503');
    expect(popover?.textContent).not.toContain('2/0');
    expect(popover?.textContent).toContain('Background tasks running');
    const childrenNode = popover?.querySelector(
      '[data-web-shell-session-details-children]',
    );
    expect(childrenNode?.textContent).toContain('3 sub-sessions');
    expect(popover?.textContent).toContain('#42');
    expect(
      popover?.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
    expect(
      popover?.querySelector('[data-web-shell-pr-watch-summary]'),
    ).toBeNull();

    const refreshBtn = popover?.querySelector<HTMLButtonElement>(
      `[data-web-shell-session-pr-refresh="${SAMPLE_PR.url}"]`,
    );
    expect(refreshBtn).not.toBeNull();
    await act(async () => {
      refreshBtn?.click();
    });
    expect(onRefreshPrs).toHaveBeenCalledTimes(1);

    // Confirm readOnly={true} still hides both SessionProgress and AutofixPrActionButton.
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <AutofixPrContext.Provider value={autofixCtx}>
            <SessionDetailsContent
              session={{
                sessionId: 'local-ro',
                workspaceCwd: '/repo',
                recencyAt: '2026-12-20T10:00:00.000Z',
                prs: [SAMPLE_PR],
              }}
              label="ReadOnly"
              time="10:15"
              completedUnread={false}
              readOnly
            />
          </AutofixPrContext.Provider>
        </I18nProvider>,
      );
    });
    expect(container.textContent).not.toContain('Latest turn started');
    expect(
      container.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
  });

  it('renders Details and Copy link in desktop menu, restores focus on dialog close, merges attention on openSummary, and auto-closes when session disappears', async () => {
    const onDetails = vi.fn();
    const onCopyLink = vi.fn();
    const onRefreshPrs = vi.fn().mockResolvedValue(undefined);
    const session = makeSession({
      prs: [SAMPLE_PR],
      queuedMessageCount: 1,
      childSessionCount: 2,
      pendingApproval: true,
    });

    // Verify resolveManagedDetailsSession merges catalog attention onto openSummary.
    const openWithoutAttention = makeSession({
      sessionId: 'sess-1',
      title: 'Fresh Title',
      prs: [SAMPLE_PR],
      pendingApproval: undefined,
      pendingQuestion: undefined,
    });
    const resolved = resolveManagedDetailsSession(
      'sess-1',
      [session],
      [],
      openWithoutAttention,
    );
    expect(resolved?.title).toBe('Fresh Title');
    expect(resolved?.pendingApproval).toBe(true);

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionActions
              session={session}
              sidebar
              lifecycle
              workspaceLabels={new Map([['ws-1', 'Repo']])}
              onAction={vi.fn()}
              onConfirm={vi.fn()}
              onRefreshPrsAsync={onRefreshPrs}
              onDetails={onDetails}
              onCopyLink={onCopyLink}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const items = Array.from(portal.querySelectorAll('[role="menuitem"]'));
    const labels = items.map((el) => el.textContent);
    expect(labels).toContain('Copy session link');
    expect(labels).toContain('Session details');
    const deleteItem = items.find((el) => el.textContent === 'Delete session');
    expect(deleteItem?.getAttribute('data-variant')).toBe('destructive');

    // The copy entry must actually run its action, not only exist in the menu.
    await act(async () => {
      (
        items.find((el) => el.textContent === 'Copy session link') as
          | HTMLElement
          | undefined
      )?.click();
    });
    expect(onCopyLink).toHaveBeenCalledWith(trigger);

    await act(async () => {
      trigger.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, button: 0 }),
      );
    });
    const reopened = Array.from(portal.querySelectorAll('[role="menuitem"]'));
    await act(async () => {
      (
        reopened.find((el) => el.textContent === 'Session details') as
          | HTMLElement
          | undefined
      )?.click();
    });
    expect(onDetails).toHaveBeenCalledWith(trigger);

    // Touch action sheet embeds full SessionDetailsContent with sidebar=true.
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSheetContext.Provider value={true}>
              <ManagedSessionActions
                session={session}
                sidebar
                lifecycle
                workspaceLabels={new Map([['ws-1', 'Repo']])}
                onAction={vi.fn()}
                onConfirm={vi.fn()}
                onRefreshPrsAsync={onRefreshPrs}
                onCopyLink={onCopyLink}
              />
            </ManagedSheetContext.Provider>
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const touchTrigger = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => {
      touchTrigger.click();
    });
    const sheetDialog = portal.querySelector('[role="dialog"]');
    expect(sheetDialog?.textContent).toContain('Latest turn started');
    expect(sheetDialog?.textContent).toContain('#42');
    expect(sheetDialog?.textContent).toContain('sess-1');

    // Desktop Details dialog restores focus to trigger on close & auto-closes when session disappears.
    const triggerBtn = document.createElement('button');
    document.body.appendChild(triggerBtn);
    const restoreRef = createRef<HTMLElement | null>();
    restoreRef.current = triggerBtn;
    const onClose = vi.fn();
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionDetailsDialog
              sessionId="sess-1"
              sessions={[session]}
              archivedSessions={[]}
              openSummary={openWithoutAttention}
              workspaceLabels={new Map([['ws-1', 'Repo']])}
              completedUnreadIds={new Set()}
              getRefreshPrsAction={() => onRefreshPrs}
              restoreFocusRef={restoreRef}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    const dialogBody = portal.querySelector(
      '[data-web-shell-session-details-dialog]',
    );
    expect(dialogBody?.textContent).toContain('Latest turn started');
    expect(dialogBody?.textContent).toContain('Repo / app');
    expect(dialogBody?.textContent).toContain('Needs approval');
    expect(
      dialogBody?.querySelector(
        `[data-web-shell-session-pr-refresh="${SAMPLE_PR.url}"]`,
      ),
    ).not.toBeNull();

    // Closing dialog restores focus to restoreRef.current (not document.body).
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionDetailsDialog
              sessionId={null}
              sessions={[session]}
              archivedSessions={[]}
              workspaceLabels={new Map([['ws-1', 'Repo']])}
              completedUnreadIds={new Set()}
              restoreFocusRef={restoreRef}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(document.activeElement).toBe(triggerBtn);
    triggerBtn.remove();

    // Transient archived-list reload (empty list while fallbackSession exists) keeps dialog open;
    // explicit deleted lifecycle or absent session without fallback triggers onClose.
    onClose.mockClear();
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionDetailsDialog
              sessionId="sess-1"
              sessions={[]}
              archivedSessions={[]}
              fallbackSession={session}
              workspaceLabels={new Map([['ws-1', 'Repo']])}
              completedUnreadIds={new Set()}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(
      portal.querySelector('[data-web-shell-session-details-dialog]'),
    ).not.toBeNull();

    // Missing session without fallback triggers onClose so sessionId never lingers as a zombie.
    onClose.mockClear();
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedSessionDetailsDialog
              sessionId="sess-deleted"
              sessions={[session]}
              archivedSessions={[]}
              workspaceLabels={new Map([['ws-1', 'Repo']])}
              completedUnreadIds={new Set()}
              onClose={onClose}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('wraps archived Managed session rows in sidebarRow SessionDetailsTooltip with real archived-at node, latest turn, and PRs', async () => {
    vi.useFakeTimers();
    const archivedSession = makeSession({
      sessionId: 'sess-arch',
      title: 'Old Task',
      lifecycleStatus: 'archived',
      prs: [SAMPLE_PR],
    });
    const provider = {
      id: 'java',
      label: 'Managed',
      listSessions: vi.fn().mockResolvedValue({
        sessions: [archivedSession],
        hasMore: false,
      }),
      getSession: vi.fn(),
      createSession: vi.fn(),
      sendMessage: vi.fn(),
      subscribe: vi.fn(),
    } as unknown as ManagedAgentProvider;

    root = createRoot(container);
    await act(async () => {
      root?.render(
        <I18nProvider language="en">
          <WebShellPortalRootContext.Provider value={portal}>
            <ManagedArchivedSessions
              provider={provider}
              clientId="client-1"
              active={false}
              workspaceNames={new Map([['ws-1', 'Repo']])}
              onSelectSession={vi.fn()}
              renderSessionActions={() => null}
              onSessionsChange={vi.fn()}
            />
          </WebShellPortalRootContext.Provider>
        </I18nProvider>,
      );
    });

    const row = container.querySelector('button')?.parentElement;
    expect(row).not.toBeNull();
    await act(async () => {
      row?.dispatchEvent(new Event('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(300);
    });

    const popover = portal.querySelector('[role="dialog"]');
    expect(popover).not.toBeNull();
    // Structural check on archived-at element (title 'Old Task' does not contain 'Archived').
    const archivedAtEl = popover?.querySelector(
      '[data-web-shell-session-details-archived-at]',
    );
    expect(archivedAtEl).not.toBeNull();
    expect(archivedAtEl?.textContent).toContain('Archived');
    expect(popover?.textContent).toContain('Latest turn started');
    expect(popover?.textContent).toContain('#42');
    expect(popover?.textContent).toContain('sess-arch');
    // sidebarRow ensures copy button exists and is keyboard reachable (not tabIndex=-1).
    const copyBtn = popover?.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy session ID"]',
    );
    expect(copyBtn).not.toBeNull();
    expect(copyBtn?.getAttribute('tabindex')).not.toBe('-1');
    // Archived rows run in the Local host shell but must not surface the
    // local-daemon PR write actions.
    expect(
      popover?.querySelector('[data-testid="autofix-pr-action"]'),
    ).toBeNull();
    expect(
      popover?.querySelector('[data-web-shell-pr-watch-summary]'),
    ).toBeNull();
  });
});
