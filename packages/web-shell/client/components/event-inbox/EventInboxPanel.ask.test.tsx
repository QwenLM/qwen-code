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
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonInboxAnalysis,
  DaemonInboxCase,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { INBOX_BUSY_RETRY_DELAYS_MS } from './inbox-ask-request';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as DaemonSessionSummary[],
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'outer-1',
    sessionContext: undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/repo/beta', primary: false, trusted: true },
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
  analyzeInbox: vi.fn(),
  executeInboxActions: vi.fn(),
  decideInboxCase: vi.fn(),
  workspaceById: vi.fn(),
  cancel: vi.fn(),
  closeSession: vi.fn(),
  archiveSessionsData: vi.fn(),
  workspaceByCwd: () => ({ archiveSessionsData: vi.fn() }),
  archiveStandaloneSessions: vi.fn(),
  detachSession: vi.fn(),
  listStandaloneSessionsPage: vi.fn(async () => ({ sessions: [] })),
  getSessionsLiveState: vi.fn(),
};

const mockActions = {
  restoreWorktreeSession: vi.fn(),
  cancel: vi.fn(),
  releaseSession: vi.fn(),
};
const mockCatalogController = { refreshWorkspace: vi.fn() };
const mockAvailability = { getSnapshot: () => 'available' as const };
const mockLiveStateCoverage = { isEnabled: () => true };
const mockStatusReport = {
  report: { issues: [] as const },
  loading: false,
  reload: vi.fn(),
};
const mockReload = vi.fn();
const emptySessions: DaemonSessionSummary[] = [];
const emptyCwds: string[] = [];
const mockSessionResult = {
  sessionId: undefined,
  status: 'disconnected' as const,
  messages: [],
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.outerConnection,
  useWorkspace: () => ({
    capabilities: mocks.outerConnection.capabilities,
    client: mockClient,
  }),
  useActions: () => mockActions,
  useStatusReport: () => mockStatusReport,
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

const T0 = 1_700_000_000_000;

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-1',
    displayName: 'Alpha Session',
    workspaceCwd: '/repo/alpha',
    updatedAt: '2026-12-14T10:00:00.000Z',
    hasActivePrompt: false,
    ...overrides,
  };
}

function makeCase(overrides: Partial<DaemonInboxCase> = {}): DaemonInboxCase {
  return {
    id: 'case-scope',
    workspaceId: 'ws-a',
    correlationKey: 'key:case-scope',
    eventRefs: [
      { id: 'evt-a', version: 'v1' },
      { id: 'evt-a', version: 'v2' },
      { id: 'evt-b', version: 'v1' },
    ],
    policyIds: ['triage'],
    state: 'awaiting_user',
    title: 'PR smoke case',
    summary: 'Smoke shard failed',
    sessionId: 'sess-alpha',
    revision: 3,
    attempts: 0,
    createdAt: T0,
    updatedAt: T0 + 1,
    decision: {
      id: 'dec-scope-3',
      caseRevision: 3,
      settingsRevision: 1,
      action: 'create_session',
      playbookId: 'diagnose_pr_readonly',
      reason: 'Review smoke failure',
      expectedOutcome: 'Read-only report',
    },
    ...overrides,
  };
}

function action(
  actionId: string,
  overrides: Record<string, unknown> = {},
): NonNullable<DaemonInboxAnalysis['actions']>[number] {
  return {
    actionId,
    kind: 'archive_session',
    risk: 'low',
    title: `Archive ${actionId}`,
    reason: `Reason ${actionId}`,
    workspaceId: 'ws-a',
    sessionId: 'sess-alpha',
    eventId: 'evt-a',
    eventVersion: 'v1',
    executable: true,
    ...overrides,
  };
}

function makeAnalysis(
  overrides: Partial<DaemonInboxAnalysis> = {},
): DaemonInboxAnalysis {
  return {
    answer: 'Read-only analysis',
    events: [
      {
        id: 'evt-a',
        version: 'v1',
        kind: 'permission_requested',
        workspaceId: 'ws-a',
        sessionId: 'sess-alpha',
        summary: 'Permission required',
        occurredAt: T0,
      },
    ],
    groups: [
      {
        title: 'Blocking',
        reason: 'Needs review',
        disposition: 'human',
        eventIds: ['evt-a'],
      },
    ],
    actions: [],
    ...overrides,
  };
}

function parseHeader(prompt: string): Record<string, unknown> {
  const firstLine = prompt.split('\n')[0] ?? '';
  const start = firstLine.indexOf('{');
  const end = firstLine.lastIndexOf('}');
  return JSON.parse(firstLine.slice(start, end + 1)) as Record<string, unknown>;
}

function renderPanel() {
  return render(
    <I18nProvider language="en">
      <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
    </I18nProvider>,
  );
}

describe('EventInboxPanel Ask AI integration', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.scopedSessions = [];
    mockClient.getInboxAgent.mockResolvedValue({
      models: [
        { id: 'model-a', label: 'Model A' },
        { id: 'model-b', label: 'Model B' },
      ],
      messages: [],
      defaultModelId: 'model-a',
    });
    mockClient.getInboxAgentSettings.mockResolvedValue(undefined);
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'off',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('replaces an earlier manual plan with the Ask AI analysis and model without executing actions', async () => {
    mocks.scopedSessions = [makeSession()];
    const planA = makeAnalysis({
      answer: 'Plan A answer',
      actions: [action('act-a')],
    });
    const planB = makeAnalysis({
      answer: 'Plan B answer',
      events: [
        {
          id: 'evt-b',
          version: 'v1',
          kind: 'pr_attention',
          workspaceId: 'ws-a',
          sessionId: 'sess-beta',
          summary: 'Plan B event',
          occurredAt: T0 + 1000,
        },
      ],
      groups: [
        {
          title: 'Plan B group',
          reason: 'From B',
          disposition: 'human',
          eventIds: ['evt-b'],
        },
      ],
      actions: [
        action('act-b', {
          title: 'Archive B only',
          sessionId: 'sess-beta',
          eventId: 'evt-b',
        }),
      ],
    });
    mockClient.analyzeInbox
      .mockResolvedValueOnce(planA)
      .mockResolvedValueOnce(planB);

    await act(async () => {
      renderPanel();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-item-act-a')).toBeTruthy(),
    );
    expect(
      screen
        .getByTestId('inbox-action-checkbox-act-a')
        .getAttribute('data-state'),
    ).toBe('checked');
    const manualDraft = screen.getByLabelText(
      'Ask about these events…',
    ) as HTMLInputElement;
    fireEvent.change(manualDraft, {
      target: { value: 'Manual draft not sent yet' },
    });

    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-model'), {
      target: { value: 'model-b' },
    });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'What should I do about B?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );
    expect(mockClient.analyzeInbox).toHaveBeenLastCalledWith(
      expect.objectContaining({ modelServiceId: 'model-b' }),
      expect.any(AbortSignal),
    );

    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull();
    expect(
      (screen.getByLabelText('Select assistant model') as HTMLSelectElement)
        .value,
    ).toBe('model-b');
    await waitFor(() => expect(screen.getByText(/Plan B answer/)).toBeTruthy());
    expect(screen.getByText(/What should I do about B\?/)).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-item-act-b')).toBeTruthy(),
    );
    expect(screen.queryByTestId('inbox-action-item-act-a')).toBeNull();
    expect(
      screen
        .getByTestId('inbox-action-checkbox-act-b')
        .getAttribute('data-state'),
    ).toBe('checked');
    expect(screen.getByTestId('inbox-agent-approve-run').textContent).toContain(
      '(1)',
    );
    expect(
      (screen.getByLabelText('Ask about these events…') as HTMLInputElement)
        .value,
    ).toBe('Manual draft not sent yet');
    expect(mockClient.executeInboxActions).not.toHaveBeenCalled();
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
  });

  it('invalidates the manual plan when the drawer answer is closed without handoff, even with no executable actions', async () => {
    mocks.scopedSessions = [makeSession()];
    const planA = makeAnalysis({
      answer: 'Manual plan A answer',
      actions: [action('act-manual-a')],
    });
    const planB = makeAnalysis({
      answer: 'Fresh reset B answer',
      reset: true,
      events: [],
      groups: [],
      actions: [
        action('act-defer-b', {
          kind: 'defer',
          title: 'Defer B',
          executable: false,
        }),
      ],
    });
    mockClient.analyzeInbox
      .mockResolvedValueOnce(planA)
      .mockResolvedValueOnce(planB);

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-item-act-manual-a')).toBeTruthy(),
    );

    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Give me a fresh read' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );
    expect(screen.getByTestId('inbox-ask-answer').textContent).toContain(
      'Fresh reset B answer',
    );
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-ask-close'));

    expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull();
    expect(screen.queryByText(/Manual plan A answer/)).toBeNull();
    expect(screen.queryByTestId('inbox-action-item-act-manual-a')).toBeNull();
    expect(screen.queryByTestId('inbox-agent-action-plan')).toBeNull();
    expect(screen.queryByTestId('inbox-agent-approve-run')).toBeNull();
    expect(screen.getByText(/Fresh reset B answer/)).toBeTruthy();
    expect(mockClient.executeInboxActions).not.toHaveBeenCalled();
    expect(mockClient.decideInboxCase).not.toHaveBeenCalled();
  });

  it('clears a stale drawer result after manual re-analysis and blocks stale handoff', async () => {
    mocks.scopedSessions = [makeSession()];
    const drawerPlanA = makeAnalysis({
      answer: 'Drawer plan A answer',
      actions: [action('act-drawer-a')],
    });
    const manualPlanB = makeAnalysis({
      answer: 'Manual plan B answer',
      reset: true,
      events: [],
      groups: [],
      actions: [],
    });
    mockClient.analyzeInbox
      .mockResolvedValueOnce(drawerPlanA)
      .mockResolvedValueOnce(manualPlanB);

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Drawer plan question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-item-act-drawer-a')).toBeTruthy(),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Analyze' }));
    await waitFor(() =>
      expect(screen.getByText(/Manual plan B answer/)).toBeTruthy(),
    );
    expect(screen.queryByTestId('inbox-action-item-act-drawer-a')).toBeNull();

    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-drawer')).toBeTruthy(),
    );
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-actions')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(2);
  });

  it('invalidates only the handed-off drawer plan when Manual changes models', async () => {
    mockClient.analyzeInbox
      .mockResolvedValueOnce(makeAnalysis({ actions: [action('old')] }))
      .mockResolvedValueOnce(makeAnalysis({ actions: [action('fresh')] }));
    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'First plan' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    fireEvent.click(await screen.findByTestId('inbox-ask-open-manual'));
    fireEvent.click(await screen.findByTestId('inbox-action-checkbox-old'));

    const manualModel = screen.getByLabelText(
      'Select assistant model',
    ) as HTMLSelectElement;
    fireEvent.change(manualModel, { target: { value: 'model-b' } });
    expect(manualModel.value).toBe('model-b');
    expect(screen.queryByTestId('inbox-agent-action-plan')).toBeNull();
    expect(screen.queryByTestId('inbox-agent-approve-run')).toBeNull();
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    expect(screen.getByTestId('inbox-ask-drawer')).toBeTruthy();
    expect(screen.queryByTestId('inbox-ask-open-manual')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-actions')).toBeNull();
    expect(screen.queryByTestId('inbox-ask-answer')).toBeNull();
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByTestId('inbox-ask-model'), {
      target: { value: 'model-b' },
    });
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'New plan' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await screen.findByTestId('inbox-ask-action-fresh');
    fireEvent.click(screen.getByTestId('inbox-ask-close'));
    fireEvent.change(manualModel, { target: { value: 'model-a' } });
    expect(manualModel.value).toBe('model-a');
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(await screen.findByTestId('inbox-action-item-fresh')).toBeTruthy();
    expect(screen.queryByTestId('inbox-action-item-old')).toBeNull();
    expect(manualModel.value).toBe('model-b');
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(2);
    expect(mockClient.executeInboxActions).not.toHaveBeenCalled();
  });

  it('keeps the newest analysis when manual and drawer requests overlap', async () => {
    mocks.scopedSessions = [makeSession()];
    const manual = Promise.withResolvers<DaemonInboxAnalysis>();
    const drawer = Promise.withResolvers<DaemonInboxAnalysis>();
    mockClient.analyzeInbox
      .mockReturnValueOnce(manual.promise)
      .mockReturnValueOnce(drawer.promise);

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Latest drawer question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(2);

    await act(async () => {
      drawer.resolve(
        makeAnalysis({
          answer: 'Drawer latest answer',
          actions: [action('act-drawer-latest')],
        }),
      );
      manual.resolve(
        makeAnalysis({
          answer: 'Manual older answer',
          actions: [action('act-manual-older')],
        }),
      );
      await Promise.resolve();
    });

    expect(screen.getByTestId('inbox-ask-answer').textContent).toContain(
      'Drawer latest answer',
    );
    expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy();
    expect(screen.queryByText(/Manual older answer/)).toBeNull();
    expect(mockClient.executeInboxActions).not.toHaveBeenCalled();
  });

  it('aborts an older manual request when the drawer starts and after the drawer stops', async () => {
    mocks.scopedSessions = [makeSession()];
    const manual = Promise.withResolvers<DaemonInboxAnalysis>();
    const drawer = Promise.withResolvers<DaemonInboxAnalysis>();
    mockClient.analyzeInbox
      .mockReturnValueOnce(manual.promise)
      .mockReturnValueOnce(drawer.promise);

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    const manualSignal = mockClient.analyzeInbox.mock
      .calls[0]?.[1] as AbortSignal;
    expect(manualSignal.aborted).toBe(false);
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Drawer request that will stop' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    const drawerSignal = mockClient.analyzeInbox.mock
      .calls[1]?.[1] as AbortSignal;
    expect(manualSignal.aborted).toBe(true);
    expect(drawerSignal.aborted).toBe(false);
    fireEvent.click(screen.getByTestId('inbox-ask-stop'));
    expect(drawerSignal.aborted).toBe(true);

    await act(async () => {
      manual.resolve(
        makeAnalysis({
          answer: 'Late manual answer',
          actions: [action('act-late-manual')],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.queryByText(/Late manual answer/)).toBeNull();
    expect(screen.queryByTestId('inbox-agent-approve-run')).toBeNull();
    fireEvent.click(screen.getByTestId('inbox-ask-close'));
    expect(screen.getByRole('button', { name: 'Analyze' })).toBeTruthy();
    expect(mockClient.executeInboxActions).not.toHaveBeenCalled();
  });

  it('retries the latest drawer question when it supersedes busy manual analysis', async () => {
    mocks.scopedSessions = [makeSession()];
    const manual = Promise.withResolvers<DaemonInboxAnalysis>();
    const busyError = Object.assign(
      new Error('POST /daemon/inbox/agent: Inbox analysis in progress'),
      {
        status: 429,
        body: { error: 'Inbox analysis in progress' },
      },
    );
    mockClient.analyzeInbox
      .mockReturnValueOnce(manual.promise)
      .mockRejectedValueOnce(busyError)
      .mockResolvedValueOnce(
        makeAnalysis({
          answer: 'Drawer retried answer',
          actions: [action('act-drawer-retry')],
        }),
      );

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }));
    const manualSignal = mockClient.analyzeInbox.mock
      .calls[0]?.[1] as AbortSignal;
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Latest drawer question' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));

    expect(manualSignal.aborted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INBOX_BUSY_RETRY_DELAYS_MS[0]);
    });
    expect(screen.getByTestId('inbox-ask-answer').textContent).toContain(
      'Drawer retried answer',
    );
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(3);
    expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    await act(async () => {
      manual.resolve(
        makeAnalysis({
          answer: 'Late manual answer',
          actions: [action('act-late-manual')],
        }),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId('inbox-ask-answer').textContent).toContain(
      'Drawer retried answer',
    );
    expect(screen.queryByTestId('inbox-agent-approve-run')).toBeNull();
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(3);
  });

  it('sends registered workspace ids and event kinds for selected queue events without local paths', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-alpha',
        displayName: 'Alpha Session',
        workspaceCwd: '/repo/alpha',
        isWaitingForPermission: true,
      }),
      makeSession({
        sessionId: 'sess-beta',
        displayName: 'Beta Session',
        workspaceCwd: '/repo/beta',
        isWaitingForPermission: true,
      }),
    ];
    mockClient.analyzeInbox.mockResolvedValue(makeAnalysis());

    await act(async () => {
      renderPanel();
    });

    const cards = await screen.findAllByTestId('event-inbox-card');
    const alphaCard = cards.find((card) =>
      card.getAttribute('data-event-id')?.startsWith('/repo/alpha\0'),
    );
    expect(alphaCard).toBeTruthy();
    fireEvent.click(alphaCard!);
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Why is this blocked?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1),
    );

    const prompt = mockClient.analyzeInbox.mock.calls[0]?.[0]
      ?.question as string;
    expect(prompt).not.toContain('/repo/alpha');
    expect(prompt).not.toContain('sess-alpha\0');
    const header = parseHeader(prompt);
    expect(header).toMatchObject({
      scope: 'selected',
      selected: {
        kind: 'event',
        eventKind: 'permission_requested',
        title: 'Waiting for approval',
        summary: 'Alpha Session',
        workspaceId: 'ws-a',
        sessionId: 'sess-alpha',
      },
    });
    expect(
      (header['selected'] as Record<string, unknown>)['id'],
    ).toBeUndefined();
    expect(
      (header['selected'] as Record<string, unknown>)['eventIds'],
    ).toBeUndefined();
  });

  it('reflects workspace and binding filters in the view scope summary and prompt', async () => {
    mocks.scopedSessions = [
      makeSession({
        sessionId: 'sess-alpha',
        displayName: 'Alpha Session',
        workspaceCwd: '/repo/alpha',
        isWaitingForPermission: true,
      }),
      makeSession({
        sessionId: 'sess-beta',
        displayName: 'Beta Session',
        workspaceCwd: '/repo/beta',
        isWaitingForPermission: true,
      }),
    ];
    mockClient.analyzeInbox.mockResolvedValue(makeAnalysis());

    await act(async () => {
      renderPanel();
    });
    await screen.findAllByTestId('event-inbox-card');

    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/alpha' },
    });
    fireEvent.change(screen.getByTestId('event-inbox-binding'), {
      target: { value: 'exclude:source:review' },
    });
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    expect(screen.getByTestId('inbox-ask-context-summary').textContent).toMatch(
      /exclude:source:review/,
    );
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Summarize this view' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1),
    );
    const alphaPrompt = mockClient.analyzeInbox.mock.calls[0]?.[0]
      ?.question as string;
    expect(alphaPrompt).not.toContain('/repo/alpha');
    expect(parseHeader(alphaPrompt)).toMatchObject({
      scope: 'view',
      workspaceId: 'ws-a',
      binding: 'exclude:source:review',
    });

    fireEvent.click(screen.getByTestId('inbox-ask-close'));
    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/beta' },
    });
    fireEvent.change(screen.getByTestId('event-inbox-binding'), {
      target: { value: 'all' },
    });
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Summarize beta view' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(2),
    );
    const betaPrompt = mockClient.analyzeInbox.mock.calls[1]?.[0]
      ?.question as string;
    expect(betaPrompt).not.toContain('/repo/beta');
    expect(parseHeader(betaPrompt)).toMatchObject({
      scope: 'view',
      workspaceId: 'ws-b',
      binding: 'all',
    });
  });

  it('keeps manual selection and execution outcomes when the same analysis is handed over again', async () => {
    mocks.scopedSessions = [makeSession()];
    const plan = makeAnalysis({
      answer: 'Two action plan',
      actions: [action('act-a'), action('act-b', { title: 'Archive B' })],
    });
    mockClient.analyzeInbox.mockResolvedValue(plan);
    mockClient.executeInboxActions.mockResolvedValueOnce({
      results: [
        {
          executionId: 'exec-a',
          actionId: 'act-a',
          kind: 'archive_session',
          workspaceId: 'ws-a',
          sessionId: 'sess-alpha',
          eventId: 'evt-a',
          eventVersion: 'v1',
          title: 'Archive act-a',
          status: 'succeeded',
          executedAt: T0,
          canUndo: true,
        },
      ],
    });

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Give me two actions' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-open-manual')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-item-act-a')).toBeTruthy(),
    );
    const checkboxA = screen.getByTestId('inbox-action-checkbox-act-a');
    const checkboxB = screen.getByTestId('inbox-action-checkbox-act-b');
    expect(checkboxA.getAttribute('data-state')).toBe('checked');
    expect(checkboxB.getAttribute('data-state')).toBe('checked');

    fireEvent.click(checkboxB);
    expect(checkboxB.getAttribute('data-state')).toBe('unchecked');
    expect(screen.getByTestId('inbox-agent-approve-run').textContent).toContain(
      '(1)',
    );

    fireEvent.click(screen.getByTestId('inbox-agent-approve-run'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-action-outcome-act-a')).toBeTruthy(),
    );
    expect(mockClient.executeInboxActions).toHaveBeenCalledTimes(1);
    expect(mockClient.executeInboxActions).toHaveBeenCalledWith(
      { actionIds: ['act-a'], confirmed: true },
      expect.any(AbortSignal),
    );
    expect(checkboxB.getAttribute('data-state')).toBe('unchecked');

    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-drawer')).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull(),
    );

    expect(screen.getByTestId('inbox-action-outcome-act-a')).toBeTruthy();
    expect(checkboxA.getAttribute('data-state')).toBe('unchecked');
    expect((checkboxA as HTMLButtonElement).disabled).toBe(true);
    expect(checkboxB.getAttribute('data-state')).toBe('unchecked');
    expect((checkboxB as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByTestId('inbox-agent-approve-run').textContent).toContain(
      '(0)',
    );
    expect(
      (screen.getByTestId('inbox-agent-approve-run') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(mockClient.executeInboxActions).toHaveBeenCalledTimes(1);
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('reapplies the drawer handoff after the manual view clears and changes models', async () => {
    mocks.scopedSessions = [makeSession()];
    mockClient.analyzeInbox.mockResolvedValueOnce(
      makeAnalysis({
        answer: 'Handoff plan',
        actions: [action('act-handoff')],
      }),
    );

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inbox Agent' }));
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Plan for handoff' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    fireEvent.click(await screen.findByTestId('inbox-ask-open-manual'));
    expect(
      await screen.findByTestId('inbox-action-item-act-handoff'),
    ).toBeTruthy();

    const manualModel = screen.getByLabelText(
      'Select assistant model',
    ) as HTMLSelectElement;
    fireEvent.click(
      screen.getByRole('button', { name: 'Inbox Agent', hidden: true }),
    );
    fireEvent.change(manualModel, { target: { value: 'model-b' } });
    expect(manualModel.value).toBe('model-b');
    expect(screen.queryByTestId('inbox-action-item-act-handoff')).toBeNull();

    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.click(await screen.findByTestId('inbox-ask-open-manual'));
    expect(
      await screen.findByTestId('inbox-action-item-act-handoff'),
    ).toBeTruthy();
    expect(manualModel.value).toBe('model-a');
    expect(
      screen
        .getByTestId('inbox-action-checkbox-act-handoff')
        .getAttribute('data-state'),
    ).toBe('checked');
    expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1);
  });

  it('captures the selected scheduler case with deduplicated event ids in the Ask prompt', async () => {
    const inboxCase = makeCase();
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.getInboxAgentSettings.mockResolvedValue({
      revision: 1,
      workspaceIds: ['ws-a', 'ws-b'],
      modelServiceIds: ['model-a', 'model-b'],
      settings: {
        mode: 'assist',
        workspaceIds: ['ws-a', 'ws-b'],
        modelServiceId: 'model-a',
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
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [inboxCase] });
    mockClient.getInboxCase.mockResolvedValue({
      case: {
        ...inboxCase,
        revision: inboxCase.revision + 1,
        summary: 'Fresh detail summary',
        eventRefs: [...inboxCase.eventRefs, { id: 'evt-c', version: 'v1' }],
      },
      history: [],
    });
    mockClient.analyzeInbox.mockResolvedValue(makeAnalysis());

    await act(async () => {
      renderPanel();
    });
    fireEvent.click(
      await screen.findByRole('button', { name: /PR smoke case/ }),
    );
    await screen.findByText('Review smoke failure');
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'Why did this case fail?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(mockClient.analyzeInbox).toHaveBeenCalledTimes(1),
    );

    const prompt = mockClient.analyzeInbox.mock.calls[0]?.[0]
      ?.question as string;
    expect(prompt).not.toContain('/repo/alpha');
    expect(prompt).not.toContain('/repo/beta');
    expect(parseHeader(prompt)).toMatchObject({
      scope: 'selected',
      selected: {
        kind: 'case',
        id: 'case-scope',
        title: 'PR smoke case',
        summary: 'Fresh detail summary',
        state: 'awaiting_user',
        workspaceId: 'ws-a',
        sessionId: 'sess-alpha',
        eventIds: ['evt-a', 'evt-b', 'evt-c'],
      },
    });
  });

  it('asks before the Ask AI handoff discards a dirty settings draft', async () => {
    mocks.scopedSessions = [makeSession()];
    mockClient.getInboxAgentSettings.mockResolvedValue({
      revision: 1,
      workspaceIds: ['ws-a'],
      modelServiceIds: ['model-a'],
      settings: {
        mode: 'off',
        workspaceIds: ['ws-a'],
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
          useWorktree: true,
          archive: 'never',
          archiveDelayMinutes: 30,
        },
      },
    });
    mockClient.analyzeInbox.mockResolvedValue(
      makeAnalysis({ actions: [action('act-a')] }),
    );
    await act(async () => {
      renderPanel();
    });
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'keep my draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'What should I do?' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
    );
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-ask-drawer')).toBeTruthy();
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    expect(
      (screen.getByLabelText('Instructions') as HTMLTextAreaElement).value,
    ).toBe('keep my draft');
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-scheduler-settings-panel')).toBeNull(),
    );
    expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull();
    confirm.mockRestore();
  });
});
