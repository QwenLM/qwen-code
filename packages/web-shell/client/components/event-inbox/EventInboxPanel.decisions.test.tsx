// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonClient,
  DaemonInboxCase,
  DaemonInboxCaseDetail,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { resolveInboxDecisionScope } from './event-inbox-attention';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  mockContainerWidth: 1280,
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'outer-1',
    sessionContext: undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', primary: false, trusted: true },
      ],
      features: ['session_live_state'],
    },
  },
}));

const mockClient = {
  getInboxAgent: vi.fn(),
  getInboxAgentSettings: vi.fn(),
  getInboxAgentStatus: vi.fn(),
  listInboxCases: vi.fn(),
  getInboxCase: vi.fn(),
  decideInboxCase: vi.fn(),
  analyzeInbox: vi.fn(),
  cancel: vi.fn(),
  closeSession: vi.fn(),
  archiveSessionsData: vi.fn(),
  workspaceByCwd: () => ({ archiveSessionsData: vi.fn() }),
  archiveStandaloneSessions: vi.fn(),
  detachSession: vi.fn(),
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
  getSessionsLiveState: vi.fn(),
};

const emptySessions: DaemonSessionSummary[] = [];
const emptyCwds: string[] = [];
const emptyStatusReport = { issues: [] };
const mockActions = {
  restoreWorktreeSession: vi.fn(),
  cancel: vi.fn(),
  releaseSession: vi.fn(),
};
const mockStatusResult = {
  report: emptyStatusReport,
  loading: false,
  reload: vi.fn(),
};
const mockSessionResult = {
  sessionId: undefined,
  status: 'disconnected' as const,
  messages: [],
};
const mockAvailability = { getSnapshot: () => 'available' as const };
const mockCatalogController = { refreshWorkspace: vi.fn() };
const mockLiveStateCoverage = { isEnabled: () => true };
const mockReload = vi.fn();

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.outerConnection,
  useWorkspace: () => ({
    capabilities: mocks.outerConnection.capabilities,
    client: mockClient,
  }),
  useActions: () => mockActions,
  useStatusReport: () => mockStatusResult,
  useSession: () => mockSessionResult,
  useDaemonAvailability: () => 'available' as const,
  useDaemonAvailabilityController: () => mockAvailability,
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => ({
    sessions: mocks.scopedSessions,
    loading: false,
    reload: mockReload,
    error: null,
    stale: false,
  }),
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => ({
    sessions: emptySessions,
    reload: mockReload,
    notReadyCwds: emptyCwds,
  }),
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => mockCatalogController,
  useWorkspaceLiveStateCoverage: () => mockLiveStateCoverage,
}));

vi.mock('../../hooks/useWebShellPortalRoot', () => ({
  useWebShellPortalRoot: () => null,
}));

vi.mock('../autofixPr/AutofixPrContext', () => ({
  useAutofixPrOptional: () => null,
}));

vi.mock('./EventInboxSidePane', () => ({
  EventInboxSidePane: () => <div data-testid="side-pane" />,
}));

import { EventInboxPanel } from './EventInboxPanel';

function makeCase(
  id: string,
  overrides: Partial<DaemonInboxCase> = {},
): DaemonInboxCase {
  return {
    id,
    workspaceId: 'alpha',
    correlationKey: `key:${id}`,
    eventRefs: [{ id: `ev-${id}`, version: 'v1' }],
    policyIds: ['triage'],
    state: 'awaiting_user',
    title: `Case ${id}`,
    summary: `Summary ${id}`,
    revision: 3,
    attempts: 0,
    createdAt: 1_000,
    updatedAt: 2_000,
    decision: {
      id: `dec-${id}-3`,
      caseRevision: 3,
      settingsRevision: 1,
      action: 'create_session',
      playbookId: 'diagnose_pr_readonly',
      reason: `Reason ${id}`,
      expectedOutcome: 'Read-only report',
    },
    ...overrides,
  };
}

describe('EventInboxPanel integrated decisions workbench', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.scopedSessions = [];
    mocks.mockContainerWidth = 1280;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private cb: ResizeObserverCallback) {}
        observe() {
          this.cb(
            [
              {
                contentRect: { width: mocks.mockContainerWidth },
              } as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
        }
        disconnect() {}
      },
    );
    mockClient.getInboxAgent.mockResolvedValue({ models: [], messages: [] });
    mockClient.getInboxAgentSettings.mockResolvedValue({
      revision: 1,
      settings: {
        mode: 'assist',
        workspaceIds: ['alpha', 'beta'],
        modelServiceId: 'local',
        instructions: '',
        budgets: {
          maxModelCallsPerHour: 10,
          maxSessionsCreatedPerDay: 2,
          maxConcurrentCases: 2,
          maxAttemptsPerCase: 2,
        },
        knowledge: [],
        policies: [],
      },
      workspaceIds: ['alpha', 'beta'],
      modelServiceIds: ['local'],
    });
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('groups correlated cases across pages, switches members independently, and approves only the selected case', async () => {
    const c0 = makeCase('c0', { correlationKey: 'pr:9', title: 'PR #9 CI' });
    const c1 = makeCase('c1', {
      correlationKey: 'pr:9',
      title: 'PR #9 Conflict',
    });
    const c2 = makeCase('c2', {
      workspaceId: 'beta',
      correlationKey: 'pr:9',
      title: 'Beta PR #9',
    });
    const staleC0 = makeCase('c0', {
      correlationKey: 'pr:9',
      revision: 2,
      title: 'Stale PR #9',
    });
    mockClient.listInboxCases
      .mockResolvedValueOnce({ items: [c0, c1, c2], nextCursor: 'p2' })
      .mockResolvedValueOnce({ items: [staleC0] })
      .mockResolvedValue({ items: [c0, c2] });

    const details: Record<string, DaemonInboxCaseDetail> = {
      c0: {
        case: c0,
        history: [
          {
            at: 1500,
            state: 'awaiting_user',
            reason: 'proposed',
            decisionId: 'dec-c0-3',
          },
        ],
      },
      c1: {
        case: c1,
        history: [
          {
            at: 1600,
            state: 'awaiting_user',
            reason: 'proposed',
            decisionId: 'dec-c1-3',
          },
        ],
      },
    };
    mockClient.getInboxCase.mockImplementation(
      async (id: string) => details[id],
    );
    mockClient.decideInboxCase.mockImplementation(async (id: string) => {
      const updated: DaemonInboxCase = {
        ...details[id].case,
        revision: 4,
        state: 'ready',
      };
      details[id] = {
        case: updated,
        history: [
          ...details[id].history,
          {
            at: 2500,
            state: 'ready',
            reason: 'accept',
            decisionId: `dec-${id}-3`,
          },
        ],
      };
      return updated;
    });

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });

    // Alpha pr:9 grouped into 1 card (+1), beta pr:9 separate, stale c0 r2 deduped.
    const groupedCard = await screen.findByRole('button', { name: /PR #9 CI/ });
    expect(groupedCard.textContent).toContain('+1');
    expect(screen.queryByRole('button', { name: /Stale PR #9/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Beta PR #9/ })).toBeTruthy();

    fireEvent.click(groupedCard);
    expect(await screen.findByText('Reason c0')).toBeTruthy();

    // Switch to sibling c1 inside the same group and approve ONLY c1.
    fireEvent.click(screen.getByRole('button', { name: 'PR #9 Conflict' }));
    expect(await screen.findByText('Reason c1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() =>
      expect(mockClient.decideInboxCase).toHaveBeenCalledWith(
        'c1',
        { revision: 3, decisionId: 'dec-c1-3', choice: 'accept' },
        expect.any(AbortSignal),
      ),
    );
    expect(mockClient.decideInboxCase).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull(),
    );
    expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
  });

  it('shows read-only diagnosis results and uncertain delivery states without approval controls, and handles narrow back/Escape', async () => {
    mocks.mockContainerWidth = 390;
    const onClose = vi.fn();
    const diag = makeCase('diag', {
      title: 'Diagnosed PR',
      summary: 'Root cause is a flaky test on main.',
      decision: undefined,
    });
    const uncertain = makeCase('uncertain', {
      title: 'Uncertain delivery',
      revision: 6,
      decision: {
        id: 'dec-u-3',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'create_session',
        reason: 'Old proposal',
        expectedOutcome: 'Report',
      },
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [diag, uncertain] });
    mockClient.getInboxCase.mockImplementation(async (id: string) =>
      id === 'diag'
        ? {
            case: diag,
            history: [
              {
                at: 2100,
                state: 'awaiting_user',
                reason: 'readonly_diagnosis_ready',
                decisionId: 'dec-prev',
              },
            ],
          }
        : {
            case: uncertain,
            history: [
              {
                at: 2200,
                state: 'awaiting_user',
                reason: 'receipt_unknown',
                decisionId: 'dec-u-3',
              },
            ],
          },
    );

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel
            includeOtherWorkspaces
            onClose={onClose}
            onOpenSession={vi.fn()}
          />
        </I18nProvider>,
      );
    });

    // Narrow Decisions Home exposes event-inbox-back while no detail is open.
    expect(await screen.findByTestId('event-inbox-back')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Diagnosed PR/ }));
    expect(
      await screen.findByText(
        'Read-only diagnosis complete. No fix was applied.',
      ),
    ).toBeTruthy();
    expect(
      within(screen.getByRole('article')).getByText(
        'Root cause is a flaky test on main.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    // Only InboxCaseLayout's Back button exists while detail is open.
    expect(screen.queryByTestId('event-inbox-back')).toBeNull();
    expect(screen.getAllByRole('button', { name: /^back$/i })).toHaveLength(1);

    // Escape closes detail first instead of exiting Inbox Agent.
    fireEvent.keyDown(screen.getByRole('region', { name: 'Inbox Agent' }), {
      key: 'Escape',
    });
    await waitFor(() =>
      expect(screen.getByTestId('event-inbox-back')).toBeTruthy(),
    );
    expect(onClose).not.toHaveBeenCalled();

    // Open uncertain delivery case: warning visible, no Approve or Redirect.
    fireEvent.click(screen.getByRole('button', { name: /Uncertain delivery/ }));
    expect(
      await screen.findByText(/Needs decision · Delivery uncertain/i),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Redirect and replan' }),
    ).toBeNull();
  });

  it('revalidates a cached decision snapshot when returning from all events', async () => {
    const fresh = makeCase('fresh', { title: 'Fresh case' });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(await screen.findByText('No cases in this view')).toBeTruthy();
    expect(mockClient.listInboxCases).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'All events' }));
    const decisionsButton = await screen.findByRole('button', {
      name: 'Needs my decision',
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [fresh] });
    fireEvent.click(decisionsButton);
    expect(
      await screen.findByRole('button', { name: /Fresh case/ }),
    ).toBeTruthy();
    expect(mockClient.listInboxCases).toHaveBeenCalledTimes(2);
  });

  it('shows a retryable failure instead of an empty decision list after a 503', async () => {
    const active = makeCase('active', { title: 'Active decision' });
    const done = makeCase('done', {
      title: 'Finished work',
      state: 'completed',
      decision: undefined,
    });
    let awaitingCalls = 0;
    mockClient.listInboxCases.mockImplementation(
      async (query: { state?: string }) => {
        if (query.state === 'awaiting_user') {
          awaitingCalls += 1;
          if (awaitingCalls === 1) return { items: [active] };
          throw Object.assign(new Error('unavailable'), { status: 503 });
        }
        return { items: [done] };
      },
    );
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(
      await screen.findByRole('button', { name: /Active decision/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    expect(
      await screen.findByRole('button', { name: /Finished work/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.queryByText('No cases in this view')).toBeNull();
  });

  it('recovers the shared snapshot when a tab switch revalidates a failed decision load', async () => {
    const active = makeCase('active', { title: 'Recovered decision' });
    const done = makeCase('done', {
      title: 'Finished work',
      state: 'completed',
      decision: undefined,
    });
    let awaitingCalls = 0;
    mockClient.listInboxCases.mockImplementation(
      async (query: { state?: string }) => {
        if (query.state === 'awaiting_user') {
          awaitingCalls += 1;
          if (awaitingCalls === 2) {
            throw Object.assign(new Error('unavailable'), { status: 503 });
          }
          return { items: [active] };
        }
        return { items: [done] };
      },
    );
    const scope = resolveInboxDecisionScope(
      mocks.outerConnection.capabilities.workspaces,
    );
    function SnapshotProbe() {
      const snapshot = useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        scope,
      );
      return (
        <output data-testid="snapshot-count">
          {snapshot.available ? snapshot.cases.length : 'unavailable'}
        </output>
      );
    }
    await act(async () => {
      render(
        <>
          <SnapshotProbe />
          <I18nProvider language="en">
            <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
          </I18nProvider>
        </>,
      );
    });
    expect(
      await screen.findByRole('button', { name: /Recovered decision/ }),
    ).toBeTruthy();
    expect(screen.getByTestId('snapshot-count').textContent).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    expect(
      await screen.findByRole('button', { name: /Finished work/ }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.getByTestId('snapshot-count').textContent).toBe(
      'unavailable',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    expect(
      await screen.findByRole('button', { name: /Recovered decision/ }),
    ).toBeTruthy();
    expect(screen.queryByText("Couldn't load decisions.")).toBeNull();
    expect(screen.getByTestId('snapshot-count').textContent).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'All events' }));
    expect(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    ).toBeTruthy();
  });

  it('returns an auto-opened workbench to raw events when the scheduler is confirmed off', async () => {
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    const scope = resolveInboxDecisionScope(
      mocks.outerConnection.capabilities.workspaces,
    );
    function SnapshotProbe() {
      useInboxDecisionSnapshot(mockClient as unknown as DaemonClient, scope);
      return null;
    }
    render(<SnapshotProbe />);
    await waitFor(() =>
      expect(mockClient.listInboxCases).toHaveBeenCalledTimes(1),
    );
    await act(async () => {});
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'off',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull(),
    );
    expect(screen.queryByText('No cases in this view')).toBeNull();
    expect(
      screen.getByTestId('event-inbox-list-pane').hasAttribute('inert'),
    ).toBe(false);
  });
});
