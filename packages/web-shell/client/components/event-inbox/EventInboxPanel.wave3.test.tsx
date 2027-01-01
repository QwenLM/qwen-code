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
  DaemonInboxCase,
  DaemonInboxCaseDetail,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { PREFERENCE_SIGNALS_STORAGE_KEY } from './inbox-preference-suggestions';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'outer-wave3',
    sessionContext: undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
      ],
      features: ['session_live_state'],
    } as {
      workspaceCwd: string;
      workspaces: Array<{
        id: string;
        cwd: string;
        primary?: boolean;
        trusted: boolean;
      }>;
      features: string[];
    },
  },
}));

const mockClient = {
  getInboxAgent: vi.fn(),
  getInboxAgentSettings: vi.fn(),
  getInboxAgentStatus: vi.fn(),
  updateInboxAgentSettings: vi.fn(),
  listInboxCases: vi.fn(),
  getInboxCase: vi.fn(),
  decideInboxCase: vi.fn(),
  requestRest: vi.fn(),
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

function makeBetaVerified(): DaemonInboxCaseDetail {
  const beta = makeCase('done-beta', {
    workspaceId: 'beta',
    state: 'completed',
    sessionId: 'worker-done-beta',
    attempts: 1,
    title: 'Beta Done PR',
  });
  return {
    case: beta,
    history: [
      {
        at: 10_000,
        state: 'running',
        reason: 'receipt',
        decisionId: 'dec-done-beta-3',
      },
      {
        at: 60_000,
        state: 'verifying',
        reason: 'verify',
        decisionId: 'dec-done-beta-3',
      },
      {
        at: 121_000,
        state: 'completed',
        reason: 'completed',
        decisionId: 'dec-done-beta-3',
      },
    ],
  };
}

function makeCase(
  id: string,
  overrides: Partial<DaemonInboxCase> = {},
): DaemonInboxCase {
  return {
    id,
    workspaceId: 'alpha',
    correlationKey: `pr:${id}`,
    eventRefs: [{ id: `ev-${id}::pr_attention`, version: 'v1' }],
    policyIds: ['triage'],
    state: 'awaiting_user',
    title: `Case ${id}`,
    summary: `Summary ${id}`,
    revision: 3,
    attempts: 0,
    createdAt: 1_000,
    updatedAt: 121_000,
    decision: {
      id: `dec-${id}-3`,
      caseRevision: 3,
      settingsRevision: 1,
      action: 'dispatch_playbook',
      playbookId: 'diagnose_pr_readonly',
      targetSessionId: `worker-${id}`,
      reason: `Reason ${id}`,
      expectedOutcome: 'Read-only report',
    },
    ...overrides,
  };
}

describe('EventInboxPanel Wave 3 integration (S11 / S12)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Reflect.deleteProperty(mockClient, 'inboxLearning');
    window.localStorage.removeItem(PREFERENCE_SIGNALS_STORAGE_KEY);
    mocks.scopedSessions = [];
    mocks.outerConnection.capabilities = {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
      ],
      features: ['session_live_state'],
    };
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private cb: ResizeObserverCallback) {}
        observe() {
          this.cb(
            [{ contentRect: { width: 1280 } } as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
        }
        disconnect() {}
      },
    );
    mockClient.getInboxAgent.mockResolvedValue({
      models: [{ id: 'local', label: 'Local' }],
      defaultModelId: 'local',
      messages: [],
    });
    mockClient.getInboxAgentSettings.mockResolvedValue({
      revision: 1,
      settings: {
        mode: 'assist',
        workspaceIds: ['alpha'],
        modelServiceId: 'local',
        instructions: '',
        session: { archiveDelayMinutes: 30 },
        limits: {
          maxModelCallsPerHour: 10,
          maxSessionsCreatedPerDay: 2,
          maxConcurrentCases: 2,
          maxAttemptsPerCase: 2,
        },
        knowledge: [],
        policies: [],
      },
      workspaceIds: ['alpha'],
      modelServiceIds: ['local'],
    });
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.requestRest.mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({}),
    } as Response);
  });

  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(PREFERENCE_SIGNALS_STORAGE_KEY);
    vi.unstubAllGlobals();
  });

  it('wires S11 safe preference draft suggestion after 3 distinct approvals without auto-saving', async () => {
    const safeCases = [
      makeCase('safe-1', { title: 'Safe PR 1' }),
      makeCase('safe-2', { title: 'Safe PR 2' }),
      makeCase('safe-3', { title: 'Safe PR 3' }),
    ];
    const unsafeCase = makeCase('unsafe-1', {
      title: 'Archive PR 1',
      decision: {
        id: 'dec-unsafe-1',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'archive_session',
        targetSessionId: 'sess-archive-1',
        reason: 'Cleanup',
        expectedOutcome: 'Archived',
      },
    });
    const all = [unsafeCase, ...safeCases];
    const details = new Map<string, DaemonInboxCaseDetail>(
      all.map((entry) => [
        entry.id,
        {
          case: entry,
          history: [
            {
              at: 2_000,
              state: 'awaiting_user',
              reason: 'proposed',
              decisionId: entry.decision?.id,
            },
          ],
        },
      ]),
    );
    mockClient.listInboxCases.mockResolvedValue({ items: all });
    mockClient.requestRest.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        events: all.map((entry) => ({
          id: entry.eventRefs[0]?.id,
          version: entry.eventRefs[0]?.version,
          kind: 'pr_attention',
          workspaceId: entry.workspaceId,
        })),
      }),
    } as Response);
    mockClient.getInboxCase.mockImplementation(async (id: string) =>
      details.get(id),
    );
    mockClient.decideInboxCase.mockImplementation(async (id: string) => {
      const current = details.get(id)!;
      const next: DaemonInboxCase = {
        ...current.case,
        revision: current.case.revision + 1,
        state: 'ready',
      };
      details.set(id, {
        case: next,
        history: [
          ...current.history,
          { at: 3_000, state: 'ready', reason: 'accept' },
        ],
      });
      return next;
    });

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });

    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();

    // Approve unsafe archive_session + 2 safe cases: still below threshold (0px).
    for (const title of ['Archive PR 1', 'Safe PR 1', 'Safe PR 2']) {
      fireEvent.click(
        await screen.findByRole('button', { name: new RegExp(title) }),
      );
      fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull(),
      );
    }
    expect(screen.queryByTestId('inbox-preference-suggestion-bar')).toBeNull();

    // 3rd distinct safe approval surfaces compact draft suggestion bar with 0 PATCHes.
    fireEvent.click(await screen.findByRole('button', { name: /Safe PR 3/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const bar = await screen.findByTestId('inbox-preference-suggestion-bar');
    expect(bar).toBeTruthy();
    expect(mockClient.updateInboxAgentSettings).not.toHaveBeenCalled();

    // Review draft opens Settings with unsaved assist/disabled policy draft.
    fireEvent.click(within(bar).getByRole('button', { name: 'Review draft' }));
    expect(
      await screen.findByRole('button', { name: 'Save settings' }),
    ).toBeTruthy();
    expect(mockClient.updateInboxAgentSettings).not.toHaveBeenCalled();

    // Return to decisions and dismiss suggestion permanently.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(true);
    fireEvent.click(screen.getByRole('button', { name: 'Needs my decision' }));
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockRestore();
    const barAgain = await screen.findByTestId(
      'inbox-preference-suggestion-bar',
    );
    fireEvent.click(within(barAgain).getByRole('button', { name: 'Not now' }));
    await waitFor(() =>
      expect(
        screen.queryByTestId('inbox-preference-suggestion-bar'),
      ).toBeNull(),
    );
    expect(mockClient.updateInboxAgentSettings).not.toHaveBeenCalled();
  });

  it('wires S12 outcome card with read-only recheck and trusted-workspace Open session', async () => {
    const onOpenSession = vi.fn();
    const verified = makeCase('done-1', {
      state: 'completed',
      sessionId: 'worker-done-1',
      title: 'Verified Done PR',
      attempts: 1,
    });
    const unverified = makeCase('done-2', {
      state: 'completed',
      title: 'Unverified Done PR',
      attempts: 1,
      decision: {
        id: 'dec-done-2',
        caseRevision: 3,
        settingsRevision: 1,
        action: 'create_session',
        reason: 'Create',
        expectedOutcome: 'Created',
      },
    });
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user'
          ? { items: [] }
          : { items: [verified, unverified] },
    );
    mockClient.getInboxCase.mockImplementation(async (id: string) =>
      id === 'done-1'
        ? {
            case: verified,
            history: [
              {
                at: 10_000,
                state: 'running',
                reason: 'receipt',
                decisionId: 'dec-done-1-3',
              },
              {
                at: 60_000,
                state: 'verifying',
                reason: 'verify',
                decisionId: 'dec-done-1-3',
              },
              {
                at: 121_000,
                state: 'completed',
                reason: 'completed',
                decisionId: 'dec-done-1-3',
              },
            ],
          }
        : {
            case: unverified,
            history: [
              {
                at: 121_000,
                state: 'completed',
                reason: 'completed',
                decisionId: 'dec-done-2',
              },
            ],
          },
    );

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel
            includeOtherWorkspaces
            onOpenSession={onOpenSession}
          />
        </I18nProvider>,
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Completed' }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Verified Done PR/ }),
    );
    const verifiedCard = await screen.findByTestId('inbox-case-outcome-card');
    expect(verifiedCard.getAttribute('data-outcome-kind')).toBe(
      'verified_completed',
    );

    const callsBeforeRecheck = mockClient.getInboxCase.mock.calls.length;
    fireEvent.click(
      within(verifiedCard).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(mockClient.getInboxCase.mock.calls.length).toBeGreaterThan(
        callsBeforeRecheck,
      ),
    );
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();

    fireEvent.click(
      within(verifiedCard).getByRole('button', { name: 'Open session' }),
    );
    expect(onOpenSession).toHaveBeenCalledWith('worker-done-1', '/repo/alpha');

    // Switch to unverified completed case: warns anomaly, no Open session.
    fireEvent.click(
      await screen.findByRole('button', { name: /Unverified Done PR/ }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByTestId('inbox-case-outcome-card')
          .getAttribute('data-outcome-kind'),
      ).toBe('completed_unverified'),
    );
    expect(
      screen
        .getByTestId('inbox-case-outcome-card')
        .getAttribute('data-outcome-anomaly'),
    ).toBe('true');
    expect(
      within(screen.getByTestId('inbox-case-outcome-card')).queryByRole(
        'button',
        { name: 'Open session' },
      ),
    ).toBeNull();
  });

  it('hides Open session on a locked panel when the case belongs to another visible workspace', async () => {
    const onOpenSession = vi.fn();
    mocks.outerConnection.capabilities = {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', trusted: true },
      ],
      features: ['session_live_state'],
    };
    const detail = makeBetaVerified();
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [] } : { items: [detail.case] },
    );
    mockClient.getInboxCase.mockResolvedValue(detail);

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel
            includeOtherWorkspaces
            workspaceCwd="/repo/alpha"
            onOpenSession={onOpenSession}
          />
        </I18nProvider>,
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Completed' }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Beta Done PR/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('verified_completed');
    expect(
      within(card).queryByRole('button', { name: 'Open session' }),
    ).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  async function expectBetaOpenSessionHidden(
    workspaces: Array<{
      id: string;
      cwd: string;
      primary?: boolean;
      trusted: boolean;
    }>,
  ) {
    mocks.outerConnection.capabilities.workspaces = workspaces;
    const detail = makeBetaVerified();
    const onOpenSession = vi.fn();
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [] } : { items: [detail.case] },
    );
    mockClient.getInboxCase.mockResolvedValue(detail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel
            includeOtherWorkspaces
            onOpenSession={onOpenSession}
          />
        </I18nProvider>,
      );
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Completed' }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Beta Done PR/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(
      within(card).queryByRole('button', { name: 'Open session' }),
    ).toBeNull();
    expect(onOpenSession).not.toHaveBeenCalled();
  }

  it('hides Open session when the case workspace is unregistered', async () => {
    await expectBetaOpenSessionHidden([
      { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
    ]);
  });

  it('hides Open session when the case workspace is untrusted', async () => {
    await expectBetaOpenSessionHidden([
      { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
      { id: 'beta', cwd: '/repo/beta', trusted: false },
    ]);
  });

  it('hides Open session when the case workspace is an untrusted primary', async () => {
    await expectBetaOpenSessionHidden([
      { id: 'beta', cwd: '/repo/beta', primary: true, trusted: false },
    ]);
  });

  it('opens a cross-workspace trusted handler session when the panel is unlocked', async () => {
    const onOpenSession = vi.fn();
    mocks.outerConnection.capabilities = {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', trusted: true },
      ],
      features: ['session_live_state'],
    };
    const detail = makeBetaVerified();
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [] } : { items: [detail.case] },
    );
    mockClient.getInboxCase.mockResolvedValue(detail);

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel
            includeOtherWorkspaces
            onOpenSession={onOpenSession}
          />
        </I18nProvider>,
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Completed' }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Beta Done PR/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Open session' }));
    expect(onOpenSession).toHaveBeenCalledWith(
      'worker-done-beta',
      '/repo/beta',
    );
  });

  it('keeps the detail closed when a pending recheck resolves after navigating back', async () => {
    const verified = makeCase('done-1', {
      state: 'completed',
      sessionId: 'worker-done-1',
      title: 'Verified Done PR',
      attempts: 1,
    });
    const detail: DaemonInboxCaseDetail = {
      case: verified,
      history: [
        {
          at: 10_000,
          state: 'running',
          reason: 'receipt',
          decisionId: 'dec-done-1-3',
        },
        {
          at: 60_000,
          state: 'verifying',
          reason: 'verify',
          decisionId: 'dec-done-1-3',
        },
        {
          at: 121_000,
          state: 'completed',
          reason: 'completed',
          decisionId: 'dec-done-1-3',
        },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [] } : { items: [verified] },
    );
    let resolveRecheck: ((value: DaemonInboxCaseDetail) => void) | undefined;
    const recheckResponse = new Promise<DaemonInboxCaseDetail>((resolve) => {
      resolveRecheck = resolve;
    });
    mockClient.getInboxCase
      .mockResolvedValueOnce(detail)
      .mockReturnValueOnce(recheckResponse);

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });

    fireEvent.click(await screen.findByRole('button', { name: 'Completed' }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Verified Done PR/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(mockClient.getInboxCase.mock.calls.length).toBe(2),
    );
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull();

    await act(async () => {
      resolveRecheck?.(detail);
      await recheckResponse;
    });
    expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull();
    expect(
      screen.getByRole('button', { name: /Verified Done PR/ }),
    ).toBeTruthy();
  });

  it.each([
    [
      'awaiting_user receipt_unknown',
      'awaiting_user',
      [
        [10_000, 'dispatching', 'intent'],
        [20_000, 'awaiting_user', 'receipt_unknown'],
      ],
    ],
    [
      'cancelled intent',
      'cancelled',
      [
        [10_000, 'dispatching', 'intent'],
        [20_000, 'cancelled', 'cancel'],
      ],
    ],
  ] as const)(
    'updates card to dispatch_failed and clears progress uncertainty after recheck (%s)',
    async (_name, caseState, rawHistory) => {
      const id = `dispatch-${caseState}`;
      const initial = makeCase(id, {
        state: caseState,
        sessionId: 'source-session',
        title: `Dispatch Failed ${caseState} Case`,
        attempts: 1,
      });
      const decisionId = initial.decision?.id;
      const baseHistory: DaemonInboxCaseDetail['history'] = rawHistory.map(
        ([at, state, reason]) => ({ at, state, reason, decisionId }),
      );
      const initialDetail: DaemonInboxCaseDetail = {
        case: initial,
        history: baseHistory,
      };
      const updatedDetail: DaemonInboxCaseDetail = {
        case: {
          ...initial,
          revision: initial.revision + 1,
          updatedAt: 130_000,
        },
        history: [
          ...baseHistory,
          {
            at: 130_000,
            state: caseState,
            reason: 'dispatch_failed',
            decisionId,
          },
        ],
      };
      const pendingCase: DaemonInboxCase = {
        ...initial,
        state: 'pending',
        revision: initial.revision + 2,
        updatedAt: 140_000,
        decision: undefined,
      };
      const pendingHistory: DaemonInboxCaseDetail['history'] = [
        ...updatedDetail.history,
        { at: 140_000, state: 'pending', reason: 'retry', decisionId },
      ];
      const pendingDetail: DaemonInboxCaseDetail = {
        case: pendingCase,
        history: pendingHistory,
      };
      const cancelledCase: DaemonInboxCase = {
        ...pendingCase,
        state: 'cancelled',
        revision: initial.revision + 3,
        updatedAt: 150_000,
      };
      const cancelledDetail: DaemonInboxCaseDetail = {
        case: cancelledCase,
        history: [
          ...pendingHistory,
          { at: 150_000, state: 'cancelled', reason: 'cancel' },
        ],
      };
      mockClient.listInboxCases.mockImplementation(
        async ({ state }: { state?: string }) =>
          caseState === 'awaiting_user'
            ? state === 'awaiting_user'
              ? { items: [initial] }
              : { items: [] }
            : state === 'awaiting_user'
              ? { items: [] }
              : { items: [initial] },
      );
      mockClient.getInboxCase.mockReset();
      mockClient.decideInboxCase.mockReset();
      mockClient.getInboxCase
        .mockResolvedValueOnce(initialDetail)
        .mockResolvedValueOnce(updatedDetail)
        .mockResolvedValueOnce(pendingDetail)
        .mockResolvedValueOnce(cancelledDetail)
        .mockResolvedValue(cancelledDetail);
      mockClient.decideInboxCase
        .mockResolvedValueOnce(pendingCase)
        .mockResolvedValueOnce(cancelledCase);

      await act(async () => {
        render(
          <I18nProvider language="en">
            <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
          </I18nProvider>,
        );
      });

      fireEvent.click(
        await screen.findByRole('button', {
          name:
            caseState === 'awaiting_user' ? 'Needs my decision' : 'Completed',
        }),
      );
      fireEvent.click(
        await screen.findByRole('button', {
          name: new RegExp(initial.title),
        }),
      );
      const card = await screen.findByTestId('inbox-case-outcome-card');
      expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
      const progressBefore = card.nextElementSibling as HTMLElement;
      expect(progressBefore.querySelector('strong')?.textContent).toMatch(
        /Delivery uncertain/,
      );
      if (caseState === 'awaiting_user') {
        expect(screen.getByText(/Delivery is unconfirmed/)).toBeTruthy();
        expect(
          (
            screen.getByRole('button', {
              name: 'Retry',
            }) as HTMLButtonElement
          ).disabled,
        ).toBe(true);
      } else {
        expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      }

      fireEvent.click(
        within(card).getByRole('button', { name: 'Re-check status' }),
      );
      await waitFor(() =>
        expect(
          screen
            .getByTestId('inbox-case-outcome-card')
            .getAttribute('data-outcome-kind'),
        ).toBe('dispatch_failed'),
      );
      const updatedCard = screen.getByTestId('inbox-case-outcome-card');
      const progressAfter = updatedCard.nextElementSibling as HTMLElement;
      expect(progressAfter.querySelector('strong')?.textContent).toBe(
        caseState === 'awaiting_user' ? 'Needs decision' : 'Cancelled',
      );
      expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
      expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
      expect(mockClient.updateInboxAgentSettings).not.toHaveBeenCalled();
      expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
      fireEvent.click(within(progressAfter).getByText('History'));
      expect(progressAfter.querySelectorAll('details li')).toHaveLength(3);
      expect(progressAfter.textContent).toContain('Dispatch failed');
      if (caseState === 'awaiting_user') {
        const retry = screen.getByRole('button', {
          name: 'Retry',
        }) as HTMLButtonElement;
        expect(retry.disabled).toBe(false);
        fireEvent.click(retry);
        await waitFor(() =>
          expect(mockClient.decideInboxCase).toHaveBeenCalledTimes(1),
        );
        expect(mockClient.decideInboxCase).toHaveBeenCalledWith(
          id,
          {
            revision: initial.revision + 1,
            choice: 'retry',
            decisionId,
          },
          expect.any(AbortSignal),
        );
        await waitFor(() =>
          expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull(),
        );
        const pendingHistorySummary = screen.getByText('History');
        const pendingHistoryDetails = pendingHistorySummary.closest('details');
        const pendingProgress = pendingHistoryDetails?.parentElement;
        expect(screen.getByText('Dispatch failed').closest('details')).toBe(
          pendingHistoryDetails,
        );
        expect(pendingProgress?.querySelector('strong')?.textContent).toBe(
          'Pending',
        );
        fireEvent.click(pendingHistorySummary);
        expect(pendingProgress?.querySelectorAll('details li')).toHaveLength(4);
        expect(pendingProgress?.textContent).toContain('Dispatch failed');
        expect(pendingProgress?.textContent).toContain('retry');
        await waitFor(() =>
          expect(
            (
              screen.getByRole('button', {
                name: 'Cancel case',
              }) as HTMLButtonElement
            ).disabled,
          ).toBe(false),
        );
        fireEvent.click(screen.getByRole('button', { name: 'Cancel case' }));
        await waitFor(() =>
          expect(
            screen
              .getByTestId('inbox-case-outcome-card')
              .getAttribute('data-outcome-kind'),
          ).toBe('cancelled'),
        );
        const cancelledCard = screen.getByTestId('inbox-case-outcome-card');
        expect(cancelledCard.getAttribute('data-outcome-kind')).not.toBe(
          'dispatch_failed',
        );
        expect(
          cancelledCard.nextElementSibling?.querySelector('strong')
            ?.textContent,
        ).toBe('Cancelled');
        expect(mockClient.decideInboxCase).toHaveBeenCalledTimes(2);
      } else {
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
      }
    },
  );

  it('removes a re-checked cancelled case from the decision snapshot and list', async () => {
    const initial = makeCase('recheck-cancel', {
      state: 'awaiting_user',
      sessionId: 'source-session',
      title: 'Recheck Cancelled Row',
      attempts: 1,
    });
    const decisionId = initial.decision?.id;
    const initialDetail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId,
        },
      ],
    };
    const cancelled: DaemonInboxCase = {
      ...initial,
      state: 'cancelled',
      revision: initial.revision + 1,
      updatedAt: 130_000,
    };
    const cancelledDetail: DaemonInboxCaseDetail = {
      case: cancelled,
      history: [
        ...initialDetail.history,
        { at: 120_000, state: 'cancelled', reason: 'cancel', decisionId },
        {
          at: 130_000,
          state: 'cancelled',
          reason: 'not_delivered',
          decisionId,
        },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.getInboxCase
      .mockResolvedValueOnce(initialDetail)
      .mockResolvedValueOnce(cancelledDetail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Recheck Cancelled Row/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByTestId('inbox-case-outcome-card')
          .getAttribute('data-outcome-kind'),
      ).toBe('cancelled'),
    );
    fireEvent.click(screen.getByRole('button', { name: 'back' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Recheck Cancelled Row/ }),
      ).toBeNull(),
    );
  });

  it('restores retry and cancel actions when re-check succeeds after a failed refresh', async () => {
    const initial = makeCase('refresh-fail', {
      state: 'awaiting_user',
      sessionId: 'source-session',
      title: 'Refresh Failed Case',
      attempts: 1,
    });
    const decisionId = initial.decision?.id;
    const initialDetail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId,
        },
      ],
    };
    const failedDetail: DaemonInboxCaseDetail = {
      case: { ...initial, revision: initial.revision + 1, updatedAt: 130_000 },
      history: [
        ...initialDetail.history,
        {
          at: 130_000,
          state: 'awaiting_user',
          reason: 'dispatch_failed',
          decisionId,
        },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.decideInboxCase.mockReset();
    mockClient.getInboxCase
      .mockResolvedValueOnce(initialDetail)
      .mockRejectedValueOnce(new Error('temporary refresh failure'))
      .mockResolvedValueOnce(failedDetail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Refresh Failed Case/ }),
    );
    await screen.findByTestId('inbox-case-outcome-card');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel case' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull(),
    );
    expect(screen.queryByRole('button', { name: 'Cancel case' })).toBeNull();
    const cardBeforeRecheck = screen.getByTestId('inbox-case-outcome-card');
    fireEvent.click(
      within(cardBeforeRecheck).getByRole('button', {
        name: 'Re-check status',
      }),
    );
    await waitFor(() =>
      expect(
        screen
          .getByTestId('inbox-case-outcome-card')
          .getAttribute('data-outcome-kind'),
      ).toBe('dispatch_failed'),
    );
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel case' })).toBeTruthy();
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
    expect(mockClient.updateInboxAgentSettings).not.toHaveBeenCalled();
    expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
  });

  it('hides a stale delivery-uncertain card when recheck sees pending retry after receipt_unknown', async () => {
    const initial = makeCase('receipt-retry', {
      state: 'awaiting_user',
      sessionId: 'source-session',
      title: 'Receipt Unknown Retried Case',
      attempts: 1,
    });
    const decisionId = initial.decision?.id;
    const initialDetail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId,
        },
      ],
    };
    const pendingDetail: DaemonInboxCaseDetail = {
      case: {
        ...initial,
        state: 'pending',
        revision: initial.revision + 1,
        updatedAt: 130_000,
        decision: undefined,
      },
      history: [
        ...initialDetail.history,
        { at: 130_000, state: 'pending', reason: 'retry', decisionId },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.decideInboxCase.mockReset();
    mockClient.getInboxCase
      .mockResolvedValueOnce(initialDetail)
      .mockResolvedValueOnce(pendingDetail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: /Receipt Unknown Retried Case/,
      }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull(),
    );
    expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    const historySummary = screen.getByText('History');
    const progress = historySummary.closest('details')?.parentElement;
    expect(progress?.querySelector('strong')?.textContent).toBe('Pending');
    fireEvent.click(historySummary);
    expect(progress?.querySelectorAll('details li')).toHaveLength(3);
    expect(progress?.textContent).toContain(
      'Delivery uncertain. Check the session before taking action.',
    );
    expect(progress?.textContent).toContain('retry');
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
  });

  it('drops a recheck response when the workspace is no longer visible', async () => {
    mocks.outerConnection.capabilities = {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', trusted: true },
      ],
      features: ['session_live_state'],
    };
    const initial = makeCase('hidden-ws', {
      workspaceId: 'beta',
      state: 'awaiting_user',
      sessionId: 'source-session',
      title: 'Hidden Workspace Recheck',
      attempts: 1,
    });
    const decisionId = initial.decision?.id;
    const initialDetail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId,
        },
      ],
    };
    const failedDetail: DaemonInboxCaseDetail = {
      case: { ...initial, revision: initial.revision + 1, updatedAt: 130_000 },
      history: [
        ...initialDetail.history,
        {
          at: 130_000,
          state: 'awaiting_user',
          reason: 'dispatch_failed',
          decisionId,
        },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.decideInboxCase.mockReset();
    mockClient.getInboxCase
      .mockResolvedValueOnce(initialDetail)
      .mockResolvedValueOnce(failedDetail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Hidden Workspace Recheck/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(mockClient.getInboxCase).toHaveBeenCalledTimes(2),
    );
    await waitFor(() =>
      expect(
        (
          within(card).getByRole('button', {
            name: 'Re-check status',
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
  });

  it.each(['redirect', 'evidence'] as const)(
    'clears the unconfirmed retry lock at a %s boundary',
    async (reason) => {
      const initial = makeCase(`boundary-${reason}`, {
        state: 'awaiting_user',
        decision: undefined,
        sessionId: 'source-session',
        title: `Boundary Reset ${reason}`,
        attempts: 1,
      });
      const detail: DaemonInboxCaseDetail = {
        case: initial,
        history: [
          {
            at: 10_000,
            state: 'dispatching',
            reason: 'intent',
            decisionId: 'dec-old',
          },
          { at: 20_000, state: 'awaiting_user', reason },
        ],
      };
      mockClient.listInboxCases.mockImplementation(
        async ({ state }: { state?: string }) =>
          state === 'awaiting_user' ? { items: [initial] } : { items: [] },
      );
      mockClient.getInboxCase.mockReset();
      mockClient.decideInboxCase.mockReset();
      mockClient.getInboxCase.mockResolvedValueOnce(detail);
      await act(async () => {
        render(
          <I18nProvider language="en">
            <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
          </I18nProvider>,
        );
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'Needs my decision' }),
      );
      fireEvent.click(
        await screen.findByRole('button', { name: /Boundary Reset/ }),
      );
      const retry = (await screen.findByRole('button', {
        name: 'Retry',
      })) as HTMLButtonElement;
      expect(retry.disabled).toBe(false);
      expect(screen.queryByText(/Delivery is unconfirmed/)).toBeNull();
      expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull();
    },
  );

  it('keeps the unconfirmed retry lock for unresolved receipt_unknown across a new event', async () => {
    const initial = makeCase('receipt-unknown-evidence', {
      state: 'awaiting_user',
      decision: undefined,
      sessionId: 'source-session',
      title: 'Unresolved Receipt New Event',
      attempts: 1,
    });
    const detail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        {
          at: 10_000,
          state: 'dispatching',
          reason: 'intent',
          decisionId: 'dec-old',
        },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId: 'dec-old',
        },
        { at: 30_000, state: 'awaiting_user', reason: 'evidence' },
      ],
    };
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.decideInboxCase.mockReset();
    mockClient.getInboxCase.mockResolvedValueOnce(detail);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: /Unresolved Receipt New Event/,
      }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    expect(screen.getByText(/Delivery is unconfirmed/)).toBeTruthy();
    expect(
      (
        screen.getByRole('button', {
          name: 'Retry',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('revalidates workspace visibility after a settings update during recheck', async () => {
    mocks.outerConnection.capabilities = {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'beta', cwd: '/repo/beta', trusted: true },
      ],
      features: ['session_live_state'],
    };
    const initialSettingsView = {
      revision: 1,
      settings: {
        mode: 'assist' as const,
        workspaceIds: ['alpha', 'beta'],
        modelServiceId: 'local',
        instructions: '',
        session: { archiveDelayMinutes: 30 },
        limits: {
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
    };
    mockClient.getInboxAgentSettings.mockResolvedValue(initialSettingsView);
    const updatedView = {
      ...initialSettingsView,
      revision: 2,
      settings: { ...initialSettingsView.settings, workspaceIds: ['alpha'] },
      workspaceIds: ['alpha'],
    };
    const initial = makeCase('beta-recheck', {
      workspaceId: 'beta',
      state: 'awaiting_user',
      sessionId: 'source-session',
      title: 'Beta Recheck Race',
      attempts: 1,
    });
    const decisionId = initial.decision?.id;
    const initialDetail: DaemonInboxCaseDetail = {
      case: initial,
      history: [
        { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
        {
          at: 20_000,
          state: 'awaiting_user',
          reason: 'receipt_unknown',
          decisionId,
        },
      ],
    };
    const failedDetail: DaemonInboxCaseDetail = {
      case: { ...initial, revision: initial.revision + 1, updatedAt: 130_000 },
      history: [
        ...initialDetail.history,
        {
          at: 130_000,
          state: 'awaiting_user',
          reason: 'dispatch_failed',
          decisionId,
        },
      ],
    };
    let resolveRecheck: ((value: DaemonInboxCaseDetail) => void) | undefined;
    const recheckResponse = new Promise<DaemonInboxCaseDetail>((resolve) => {
      resolveRecheck = resolve;
    });
    const listInboxProposals = vi.fn(async () => ({ items: [] }));
    const askInboxAgentManager = vi.fn(async () => ({
      kind: 'proposal' as const,
      proposal: {
        id: 'prop-1',
        settingsRevision: 1,
        operation: 'patch_mode' as const,
        summary: 'Scope inbox to alpha',
        diffPreview: '',
        expiresAt: Date.now() + 60_000,
      },
    }));
    const applyInboxAgentProposal = vi.fn(async () => ({
      applied: true as const,
      settingsView: updatedView,
    }));
    Reflect.set(mockClient, 'inboxLearning', {
      listInboxProposals,
      askInboxAgentManager,
      applyInboxAgentProposal,
    });
    mockClient.listInboxCases.mockImplementation(
      async ({ state }: { state?: string }) =>
        state === 'awaiting_user' ? { items: [initial] } : { items: [] },
    );
    mockClient.getInboxCase.mockReset();
    mockClient.decideInboxCase.mockReset();
    mockClient.getInboxCase
      .mockResolvedValueOnce(initialDetail)
      .mockReturnValueOnce(recheckResponse);
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Needs my decision' }),
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Beta Recheck Race/ }),
    );
    const card = await screen.findByTestId('inbox-case-outcome-card');
    expect(card.getAttribute('data-outcome-kind')).toBe('delivery_uncertain');
    fireEvent.click(
      within(card).getByRole('button', { name: 'Re-check status' }),
    );
    await waitFor(() =>
      expect(mockClient.getInboxCase).toHaveBeenCalledTimes(2),
    );
    const input = await screen.findByLabelText('Manage policies and learning');
    fireEvent.change(input, { target: { value: 'Scope inbox to alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByTestId('inbox-manage-proposal');
    fireEvent.click(screen.getByTestId('inbox-manage-confirm'));
    await screen.findByText('Change applied.');
    expect(applyInboxAgentProposal).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveRecheck?.(failedDetail);
      await recheckResponse;
    });
    expect(
      screen
        .getByTestId('inbox-case-outcome-card')
        .getAttribute('data-outcome-kind'),
    ).toBe('delivery_uncertain');
    expect(screen.queryByText('Dispatch failed')).toBeNull();
  });

  it.each([
    ['evidence', 'pending'],
    ['redirect', 'pending'],
    ['pr_ready_to_merge', 'awaiting_user'],
  ] as const)(
    'stops showing the old not-delivered card after recheck sees %s (%s)',
    async (reason, nextState) => {
      const initial = makeCase(`new-event-${reason}`, {
        state: 'awaiting_user',
        sessionId: 'source-session',
        title: `Old Not Delivered ${reason}`,
        attempts: 1,
      });
      const decisionId = initial.decision?.id;
      const initialDetail: DaemonInboxCaseDetail = {
        case: initial,
        history: [
          { at: 10_000, state: 'dispatching', reason: 'intent', decisionId },
          {
            at: 20_000,
            state: 'awaiting_user',
            reason: 'not_delivered',
            decisionId,
          },
        ],
      };
      const updatedDetail: DaemonInboxCaseDetail = {
        case: {
          ...initial,
          state: nextState,
          decision: undefined,
          revision: initial.revision + 1,
          updatedAt: 130_000,
          title: `New Version ${reason}`,
        },
        history: [
          ...initialDetail.history,
          { at: 130_000, state: nextState, reason },
        ],
      };
      mockClient.listInboxCases.mockImplementation(
        async ({ state }: { state?: string }) =>
          state === 'awaiting_user' ? { items: [initial] } : { items: [] },
      );
      mockClient.getInboxCase.mockReset();
      mockClient.decideInboxCase.mockReset();
      mockClient.getInboxCase
        .mockResolvedValueOnce(initialDetail)
        .mockResolvedValueOnce(updatedDetail);
      await act(async () => {
        render(
          <I18nProvider language="en">
            <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
          </I18nProvider>,
        );
      });
      fireEvent.click(
        await screen.findByRole('button', { name: 'Needs my decision' }),
      );
      fireEvent.click(
        await screen.findByRole('button', {
          name: new RegExp(initial.title),
        }),
      );
      const card = await screen.findByTestId('inbox-case-outcome-card');
      expect(card.getAttribute('data-outcome-kind')).toBe('not_delivered');
      fireEvent.click(
        within(card).getByRole('button', { name: 'Re-check status' }),
      );
      await waitFor(() =>
        expect(screen.queryByTestId('inbox-case-outcome-card')).toBeNull(),
      );
      const historySummary = screen.getByText('History');
      const progress = historySummary.closest('details')?.parentElement;
      expect(progress?.querySelector('strong')?.textContent).toBe(
        nextState === 'pending' ? 'Pending' : 'Needs decision',
      );
      if (nextState === 'awaiting_user') {
        expect(screen.getByText(`New Version ${reason}`)).toBeTruthy();
      }
      expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
    },
  );
});
