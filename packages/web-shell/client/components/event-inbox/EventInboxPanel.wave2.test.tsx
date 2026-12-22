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
import {
  BRIEFING_WATERMARK_STORAGE_KEY,
  writeBriefingWatermark,
} from './inbox-briefing';
import { CASE_WAKE_STORAGE_KEY } from './inbox-case-wake';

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
    mockClient.getInboxAgentSettings.mockResolvedValue({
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
    });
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
});
