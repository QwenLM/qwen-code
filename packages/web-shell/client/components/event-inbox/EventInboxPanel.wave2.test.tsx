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
  renderHook,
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
import {
  BRIEFING_WATERMARK_STORAGE_KEY,
  writeBriefingWatermark,
} from './inbox-briefing';
import { CASE_WAKE_STORAGE_KEY } from './inbox-case-wake';
import { useInboxDecisionSnapshot } from './use-inbox-decision-snapshot';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'outer-wave2',
    sessionContext: undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'alpha', cwd: '/repo/alpha', primary: true, trusted: true },
      ],
      features: ['session_live_state'],
    },
  },
}));

const mockClient = {
  getInboxAgent: vi.fn(),
  getInboxAgentSettings: vi.fn(),
  updateInboxAgentSettings: vi.fn(),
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
const defaultAgentSettingsView = {
  revision: 1,
  settings: {
    mode: 'assist',
    workspaceIds: ['alpha'],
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
  workspaceIds: ['alpha'],
  modelServiceIds: ['local'],
};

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
      reason: `Reason ${id}`,
      expectedOutcome: 'Report',
    },
    ...overrides,
  };
}

describe('EventInboxPanel Wave 2 integration (S7 / S8 / S10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.removeItem(CASE_WAKE_STORAGE_KEY);
    window.localStorage.removeItem(BRIEFING_WATERMARK_STORAGE_KEY);
    mocks.scopedSessions = [];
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
      models: [{ id: 'local', label: 'Local Model' }],
      defaultModelId: 'local',
      messages: [],
    });
    mockClient.getInboxAgentSettings.mockResolvedValue(
      defaultAgentSettingsView,
    );
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 1,
      running: 1,
      callsLastHour: 0,
      createdLastDay: 0,
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.removeItem(CASE_WAKE_STORAGE_KEY);
    window.localStorage.removeItem(BRIEFING_WATERMARK_STORAGE_KEY);
    vi.unstubAllGlobals();
  });

  it('opens model settings directly while off and saves independent routes without analysis', async () => {
    const settings = {
      mode: 'off',
      workspaceIds: ['alpha'],
      instructions: '',
      policies: [],
      knowledge: [],
      limits: {
        maxConcurrentTasks: 3,
        maxTasksPerWorkspace: 2,
        maxConcurrentDecisions: 2,
        maxModelCallsPerHour: 60,
        maxNewSessionsPerDay: 10,
        maxAttemptsPerCase: 2,
      },
      session: {
        strategy: 'prefer_existing',
        allowCreate: false,
        archive: 'never',
        useWorktree: true,
        archiveDelayMinutes: 30,
      },
    };
    const view = {
      ...defaultAgentSettingsView,
      settings,
      modelServiceIds: ['flash(anthropic)', 'local'],
    };
    const savedSettings = {
      ...settings,
      modelServiceId: 'flash(anthropic)',
      executionModelServiceId: 'local',
    };
    mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'off' });
    mockClient.getInboxAgentSettings.mockResolvedValue(view);
    mockClient.updateInboxAgentSettings.mockResolvedValue({
      ...view,
      revision: 2,
      settings: savedSettings,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    const onClose = vi.fn();
    render(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          onClose={onClose}
          onOpenSession={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const decision = await screen.findByLabelText('Decision model');
    await waitFor(() => expect(decision.matches(':disabled')).toBe(false));
    expect(screen.getByTestId('event-inbox-back')).toBeTruthy();
    expect(mockClient.listInboxCases).not.toHaveBeenCalled();
    fireEvent.click(decision);
    fireEvent.click(screen.getByRole('option', { name: /flash\(anthropic\)/ }));
    fireEvent.click(screen.getByLabelText('New session model'));
    fireEvent.click(screen.getByRole('option', { name: /local/i }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    });
    expect(mockClient.updateInboxAgentSettings).toHaveBeenCalledWith(
      {
        revision: 1,
        settings: savedSettings,
      },
      expect.any(AbortSignal),
    );
    expect(await screen.findByText('Settings saved')).toBeTruthy();
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Decision model' }).textContent,
    ).toContain('flash(anthropic)');
    expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('event-inbox-back'));
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-agent')).toBeNull(),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('wires S7 local case wake with zero backend writes and S10 quiet first visit + delta dismiss', async () => {
    const c1 = makeCase('c1', { title: 'Timed Alpha Case' });
    const c2 = makeCase('c2', { title: 'Second Alpha Case', updatedAt: 3_000 });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    mockClient.getInboxCase.mockImplementation(
      async (id: string): Promise<DaemonInboxCaseDetail> => ({
        case: id === 'c1' ? c1 : c2,
        history: [
          {
            at: 2_000,
            state: 'awaiting_user',
            reason: 'proposed',
            decisionId: `dec-${id}-3`,
          },
        ],
      }),
    );

    // First visit: briefing bar is hidden (0px) and watermark is written silently.
    const first = render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    const c1Btn = await screen.findByRole('button', {
      name: /Timed Alpha Case/,
    });
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    expect(
      window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY),
    ).toBeTruthy();

    // Open c1 and snooze locally for 30 min: moves to Snoozed section, 0 backend writes.
    fireEvent.click(c1Btn);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remind later' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'In 30 min' }));
    expect(await screen.findByTestId('event-inbox-snoozed-cases')).toBeTruthy();
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();

    // Wake now restores c1 and removes Snoozed section.
    const snoozed = screen.getByTestId('event-inbox-snoozed-cases');
    fireEvent.click(snoozed.querySelector('summary')!);
    fireEvent.click(screen.getAllByRole('button', { name: 'Wake now' })[0]!);
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-snoozed-cases')).toBeNull(),
    );
    first.unmount();

    // Revisit with a newly arrived case c3: briefing bar appears, clicking item opens it, Dismiss hides it.
    writeBriefingWatermark('["alpha"]', [c1, c2], 3_000);
    const c3 = makeCase('c3', {
      title: 'Newly Arrived Case',
      updatedAt: 4_000,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2, c3] });
    mockClient.getInboxCase.mockResolvedValue({
      case: c3,
      history: [{ at: 4_000, state: 'awaiting_user', reason: 'proposed' }],
    });

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    expect(briefingRegion.textContent).toContain('1 new decision');
    fireEvent.click(screen.getByRole('button', { name: /1 new decision/ }));
    fireEvent.click(
      await within(briefingRegion).findByRole('button', {
        name: /Newly Arrived Case/,
      }),
    );
    expect(await screen.findByText('Reason c3')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() =>
      expect(
        screen.queryByRole('region', { name: 'Inbox briefing' }),
      ).toBeNull(),
    );
    expect(mockClient.analyzeInbox).not.toHaveBeenCalled();
  });

  it('wires S8 global Ask AI drawer with zero calls on open and explicit scoped submit', async () => {
    const c1 = makeCase('ask-1', { title: 'Ask Target Case' });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1] });
    mockClient.getInboxCase.mockResolvedValue({
      case: c1,
      history: [{ at: 2_000, state: 'awaiting_user', reason: 'proposed' }],
    });
    mockClient.analyzeInbox.mockResolvedValue({
      answer: 'Scoped analysis result.',
      groups: [
        {
          title: 'Human review group',
          reason: 'Needs operator choice',
          disposition: 'human',
          eventIds: ['ev-ask-1'],
        },
      ],
      events: [
        {
          id: 'ev-ask-1',
          version: 'v1',
          kind: 'pr_attention',
          workspaceId: 'alpha',
          summary: 'CI failed',
          occurredAt: 2_000,
        },
      ],
    });

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });

    fireEvent.click(
      await screen.findByRole('button', { name: /Ask Target Case/ }),
    );
    expect(await screen.findByText('Reason ask-1')).toBeTruthy();

    // Opening drawer sends 0 model requests.
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    const input = await screen.findByRole('textbox');
    expect(mockClient.analyzeInbox).not.toHaveBeenCalled();

    // Explicit submit sends scoped question including selected case metadata.
    fireEvent.change(input, { target: { value: 'Summarize risk' } });
    fireEvent.submit(input.closest('form')!);
    await waitFor(() =>
      expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1),
    );
    const call = mockClient.analyzeInbox.mock.calls[0]?.[0] as {
      modelServiceId: string;
      question?: string;
    };
    expect(call.modelServiceId).toBe('local');
    expect(call.question).toContain('Summarize risk');
    expect(call.question).toContain('Ask Target Case');
    expect(await screen.findByText('Scoped analysis result.')).toBeTruthy();
    expect(screen.getByText('Human review group')).toBeTruthy();
  });

  it('refreshes a reused decision snapshot on revisit so new cases reach the briefing while the sidebar stays mounted', async () => {
    const c1 = makeCase('reuse-1', { title: 'Initial Reused Case' });
    const c2 = makeCase('reuse-2', {
      title: 'Arrived Before Visit',
      updatedAt: 5_000,
    });
    const c3 = makeCase('reuse-3', {
      title: 'Arrived After Visit',
      updatedAt: 6_000,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1] });

    // A sidebar-like subscriber stays mounted across the panel open/close cycle.
    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.available).toBe(true));
    expect(mockClient.listInboxCases).toHaveBeenCalledTimes(1);

    // B arrives before the first visit while the sidebar snapshot is stale.
    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    const first = render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    expect(
      await screen.findByRole('button', { name: /Arrived Before Visit/ }),
    ).toBeTruthy();
    await waitFor(() => {
      const raw = window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY);
      expect(raw).toBeTruthy();
      const keys = JSON.parse(raw!).entries[0].seenCaseKeys as string[];
      expect(keys).toHaveLength(2);
    });
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    await act(async () => {});
    const callsBeforeRevisit = mockClient.listInboxCases.mock.calls.length;
    first.unmount();

    let second: ReturnType<typeof render> | undefined;
    await act(async () => {
      second = render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(
      await screen.findByRole('button', { name: /Initial Reused Case/ }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(mockClient.listInboxCases).toHaveBeenCalledTimes(
        callsBeforeRevisit + 1,
      ),
    );
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    second!.unmount();

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2, c3] });
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    expect(briefingRegion.textContent).toContain('1 new decision');
    fireEvent.click(
      within(briefingRegion).getByRole('button', {
        name: /1 new decision/,
      }),
    );
    expect(
      await within(briefingRegion).findByRole('button', {
        name: /Arrived After Visit/,
      }),
    ).toBeTruthy();
    expect(
      within(briefingRegion).queryByRole('button', {
        name: /Arrived Before Visit/,
      }),
    ).toBeNull();
    sidebar.unmount();
  });

  it('disables briefing case buttons while the scheduler is busy and restores them once loading completes', async () => {
    const c1 = makeCase('busy-1', { title: 'Initial Busy Case' });
    const c2 = makeCase('busy-2', {
      title: 'Queued Busy Case',
      updatedAt: 5_000,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1] });

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.available).toBe(true));

    const first = render(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    expect(
      await screen.findByRole('button', { name: /Initial Busy Case/ }),
    ).toBeTruthy();
    await waitFor(() =>
      expect(
        mockClient.listInboxCases.mock.calls.length,
      ).toBeGreaterThanOrEqual(2),
    );
    await waitFor(() =>
      expect(
        window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY),
      ).toBeTruthy(),
    );
    await act(async () => {});
    first.unmount();

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    mockClient.getInboxCase.mockResolvedValue({
      case: c2,
      history: [],
    } satisfies DaemonInboxCaseDetail);
    const settings = Promise.withResolvers<typeof defaultAgentSettingsView>();
    mockClient.getInboxAgentSettings.mockReturnValue(settings.promise);

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    fireEvent.click(
      await within(briefingRegion).findByRole('button', {
        name: /1 new decision/,
      }),
    );
    const caseButton = await within(briefingRegion).findByRole('button', {
      name: /Queued Busy Case/,
    });
    expect((caseButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(caseButton);
    expect(mockClient.getInboxCase).not.toHaveBeenCalled();

    await act(async () => settings.resolve(defaultAgentSettingsView));
    await waitFor(() =>
      expect((caseButton as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(caseButton);
    await waitFor(() =>
      expect(mockClient.getInboxCase).toHaveBeenCalledTimes(1),
    );
    expect(mockClient.getInboxCase.mock.calls[0]?.[0]).toBe('busy-2');
    sidebar.unmount();
  });

  it('focuses the briefing toggle after retrying a failed snapshot that recovers new decisions', async () => {
    const c1 = makeCase('fail-1', { title: 'Failure Base Case' });
    const c2 = makeCase('fail-2', {
      title: 'Recovered Arrival Case',
      updatedAt: 5_000,
    });
    writeBriefingWatermark('["alpha"]', [c1], 1_500);
    mockClient.listInboxCases.mockRejectedValue(new Error('offline'));

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.reason).toBe('failed'));

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.queryByText('Inbox is clear')).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry' });

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    fireEvent.pointerDown(retry);
    fireEvent.click(retry);
    expect(
      await screen.findByRole('button', { name: /Recovered Arrival Case/ }),
    ).toBeTruthy();
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    expect(briefingRegion.textContent).toContain('1 new decision');
    expect(document.activeElement).toBe(
      screen.getByTestId('event-inbox-new-decisions-toggle'),
    );
    expect(screen.queryByText("Couldn't load decisions.")).toBeNull();
    sidebar.unmount();
  });

  it('shows raw snapshot failure and keeps focus on a header control while settings load after keyboard retry', async () => {
    const c1 = makeCase('raw-1', { title: 'Raw Base Case' });
    mockClient.listInboxCases.mockRejectedValue(new Error('offline'));

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.reason).toBe('failed'));

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    expect(screen.queryByText('Inbox is clear')).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry' });

    const toolbar = screen.getByTestId('event-inbox-refresh');
    toolbar.focus();
    fireEvent.keyDown(toolbar, { key: 'Tab' });
    fireEvent.keyDown(toolbar, { key: 'Shift' });
    fireEvent.keyDown(toolbar, { key: 'Tab', shiftKey: true });
    retry.focus();
    fireEvent.keyDown(retry, { key: 'Enter' });
    mockClient.listInboxCases.mockResolvedValue({ items: [c1] });
    const settings = Promise.withResolvers<typeof defaultAgentSettingsView>();
    mockClient.getInboxAgentSettings.mockReturnValueOnce(settings.promise);
    fireEvent.pointerDown(retry);
    fireEvent.click(retry);

    const caseButton = (await screen.findByRole('button', {
      name: /Raw Base Case/,
    })) as HTMLButtonElement;
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-ask-ai-button'),
      ),
    );
    expect(caseButton.disabled).toBe(true);
    await act(async () => settings.resolve(defaultAgentSettingsView));
    await waitFor(() => expect(caseButton.disabled).toBe(false));
    expect(document.activeElement).toBe(
      screen.getByTestId('event-inbox-ask-ai-button'),
    );
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    sidebar.unmount();
  });

  it('focuses the briefing toggle after scheduler Retry once the watermark has loaded', async () => {
    const c1 = makeCase('sched-1', { title: 'Scheduler Base Case' });
    const c2 = makeCase('sched-2', {
      title: 'Scheduler New Case',
      updatedAt: 5_000,
    });
    writeBriefingWatermark('["alpha"]', [c1], 1_500);
    mockClient.listInboxCases.mockRejectedValue(new Error('offline'));

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.reason).toBe('failed'));

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    const agentButton = await screen.findByRole('button', {
      name: 'Inbox Agent',
    });
    await act(async () => {
      fireEvent.click(agentButton);
    });
    const decisionsView = await screen.findByTestId(
      'event-inbox-view-decisions',
    );
    await act(async () => {
      fireEvent.click(decisionsView);
    });
    const retry = await screen.findByTestId('event-inbox-scheduler-retry');

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(
      await screen.findByRole('button', { name: /Scheduler New Case/ }),
    ).toBeTruthy();
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    expect(briefingRegion.textContent).toContain('1 new decision');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-new-decisions-toggle'),
      ),
    );
    sidebar.unmount();
  });

  it('skips a failed snapshot when seeding the first-visit baseline', async () => {
    const c1 = makeCase('fv-1', { title: 'First Visit A' });
    const c2 = makeCase('fv-2', {
      title: 'First Visit B',
      updatedAt: 5_000,
    });
    mockClient.listInboxCases
      .mockResolvedValueOnce({ items: [] })
      .mockRejectedValueOnce(new Error('offline'));

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.available).toBe(true));

    let panelView: ReturnType<typeof render> | undefined;
    await act(async () => {
      panelView = render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(await screen.findByText("Couldn't load decisions.")).toBeTruthy();
    const retry = screen.getByTestId('event-inbox-scheduler-retry');

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(
      await screen.findByRole('button', { name: /First Visit B/ }),
    ).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    await waitFor(() => {
      const raw = window.localStorage.getItem(BRIEFING_WATERMARK_STORAGE_KEY);
      expect(raw).toBeTruthy();
      expect(JSON.parse(raw!).entries[0].seenCaseKeys).toHaveLength(2);
    });
    panelView!.unmount();

    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(
      await screen.findByRole('button', { name: /First Visit A/ }),
    ).toBeTruthy();
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'Inbox briefing' })).toBeNull();
    sidebar.unmount();
  });

  it('restores focus to the briefing toggle when a retained snapshot recovers after Retry', async () => {
    const c1 = makeCase('ret-1', { title: 'Retained A' });
    const c2 = makeCase('ret-2', {
      title: 'Retained B',
      updatedAt: 5_000,
    });
    writeBriefingWatermark('["alpha"]', [], 1_500);
    mockClient.listInboxCases.mockResolvedValueOnce({ items: [] });

    const sidebar = renderHook(() =>
      useInboxDecisionSnapshot(
        mockClient as unknown as DaemonClient,
        '["alpha"]',
      ),
    );
    await waitFor(() => expect(sidebar.result.current.available).toBe(true));

    mockClient.listInboxCases.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    const retry = await screen.findByTestId('event-inbox-scheduler-retry');

    mockClient.listInboxCases.mockResolvedValue({ items: [c1, c2] });
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(
      await screen.findByRole('button', { name: /Retained B/ }),
    ).toBeTruthy();
    const briefingRegion = await screen.findByRole('region', {
      name: 'Inbox briefing',
    });
    expect(briefingRegion.textContent).toContain('2 new decisions');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId('event-inbox-new-decisions-toggle'),
      ),
    );
    sidebar.unmount();
  });

  it('keeps the normal raw event fallback when the inbox assistant is unsupported', async () => {
    mockClient.getInboxAgent.mockRejectedValue(new Error('no agent route'));
    mockClient.listInboxCases.mockRejectedValue(new Error('service down'));
    await act(async () => {
      render(
        <I18nProvider language="en">
          <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
        </I18nProvider>,
      );
    });
    expect(await screen.findByText('Inbox is clear')).toBeTruthy();
    expect(screen.queryByTestId('event-inbox-snapshot-failure')).toBeNull();
    expect(screen.queryByText("Couldn't load decisions.")).toBeNull();
  });
});
