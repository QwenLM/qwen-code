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
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';

const mocks = vi.hoisted(() => ({
  scopedSessions: [] as Array<Record<string, unknown>>,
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
      ],
      features: [],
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
const emptySessions: Array<Record<string, unknown>> = [];
const emptyCwds: string[] = [];
const mockSessionResult = {
  sessionId: undefined,
  status: 'disconnected' as const,
  messages: [],
};
const scopedSessionsResult = {
  sessions: mocks.scopedSessions,
  loading: false,
  reload: mockReload,
  error: null,
  stale: false,
};
const otherWorkspaceSessionsResult = {
  sessions: emptySessions,
  reload: mockReload,
  notReadyCwds: emptyCwds,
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
  useScopedSessions: () => scopedSessionsResult,
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => otherWorkspaceSessionsResult,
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
const settings = {
  mode: 'off' as const,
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
    strategy: 'prefer_existing' as const,
    allowCreate: false,
    useWorktree: true,
    archive: 'never' as const,
    archiveDelayMinutes: 30,
  },
};
const view = {
  revision: 1,
  workspaceIds: ['ws-a'],
  modelServiceIds: ['model-a'],
  settings,
};

function makeCase(): DaemonInboxCase {
  return {
    id: 'case-scope',
    workspaceId: 'ws-a',
    correlationKey: 'key:case-scope',
    eventRefs: [{ id: 'evt-a', version: 'v1' }],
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
  };
}

function makeAnalysis(): DaemonInboxAnalysis {
  return {
    answer: 'Read-only analysis',
    events: [],
    groups: [],
    actions: [
      {
        actionId: 'act-a',
        kind: 'archive_session',
        risk: 'low',
        title: 'Archive act-a',
        reason: 'Reason act-a',
        workspaceId: 'ws-a',
        sessionId: 'sess-alpha',
        eventId: 'evt-a',
        eventVersion: 'v1',
        executable: true,
      },
    ],
  };
}

function renderPanel(
  onClose?: () => void,
  onSettingsDirtyChange?: (dirty: boolean) => void,
) {
  return render(
    <I18nProvider language="en">
      <EventInboxPanel
        includeOtherWorkspaces
        onOpenSession={vi.fn()}
        onClose={onClose}
        onSettingsDirtyChange={onSettingsDirtyChange}
      />
    </I18nProvider>,
  );
}

async function openSettingsInAgent() {
  const settingsButton = await screen.findByRole('button', {
    name: 'Settings',
    exact: true,
  });
  await waitFor(() => expect(settingsButton.matches(':disabled')).toBe(false));
  fireEvent.click(settingsButton);
  return screen.findByLabelText('Instructions');
}

async function runAskHandoff() {
  fireEvent.click(screen.getByTestId('event-inbox-ask-ai-button'));
  fireEvent.change(screen.getByTestId('inbox-ask-input'), {
    target: { value: 'What should I do?' },
  });
  fireEvent.click(screen.getByTestId('inbox-ask-submit'));
  await waitFor(() =>
    expect(screen.getByTestId('inbox-ask-answer')).toBeTruthy(),
  );
}

describe('EventInboxPanel dirty settings guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockClient.getInboxAgent.mockResolvedValue({
      models: [{ id: 'model-a', label: 'Model A' }],
      messages: [],
      defaultModelId: 'model-a',
    });
    mockClient.getInboxAgentSettings.mockResolvedValue(view);
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'off',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    mockClient.analyzeInbox.mockResolvedValue(makeAnalysis());
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (mockClient as unknown as { inboxLearning?: unknown }).inboxLearning;
  });

  it('discards the dirty draft when Ask handoff is confirmed from decisions entry', async () => {
    const onClose = vi.fn();
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [makeCase()] });
    renderPanel(onClose);
    const instructions = await openSettingsInAgent();
    fireEvent.change(instructions, { target: { value: 'old draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    await runAskHandoff();
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    expect(confirm).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-scheduler-settings-panel')).toBeNull(),
    );
    const reopened = await openSettingsInAgent();
    expect((reopened as HTMLTextAreaElement).value).toBe('');
    expect(
      screen
        .getByRole<HTMLButtonElement>('button', { name: 'Save settings' })
        .matches(':disabled'),
    ).toBe(true);
    expect(screen.queryByText(/Unsaved changes/)).toBeNull();
    fireEvent.click(screen.getByTestId('event-inbox-back'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('guards Escape and back in the settings entry with confirmation', async () => {
    const onClose = vi.fn();
    renderPanel(onClose);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-back'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    confirm.mockReturnValue(true);
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(3);
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-agent')).toBeNull(),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('guards Escape and back in the decisions entry with confirmation', async () => {
    const onClose = vi.fn();
    const onSettingsDirtyChange = vi.fn();
    mockClient.getInboxAgentStatus.mockResolvedValue({
      mode: 'assist',
      queued: 0,
      running: 0,
      callsLastHour: 0,
      createdLastDay: 0,
    });
    mockClient.listInboxCases.mockResolvedValue({ items: [makeCase()] });
    renderPanel(onClose, onSettingsDirtyChange);
    const instructions = await openSettingsInAgent();
    fireEvent.change(instructions, { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-back'));
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(onClose).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByTestId('event-inbox-back'));
    expect(confirm).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onSettingsDirtyChange).toHaveBeenLastCalledWith(false);
  });

  it('prompts for a dirty settings draft when Escape is pressed on the document body', async () => {
    const onClose = vi.fn();
    renderPanel(onClose);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('event-inbox-agent')).toBeTruthy();
    expect(screen.getByTestId('inbox-scheduler-settings-panel')).toBeTruthy();
    confirm.mockReturnValue(true);
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-agent')).toBeNull(),
    );
    expect(onClose).not.toHaveBeenCalled();
  });

  it('refreshes the agent state before reloading settings from Refresh models', async () => {
    renderPanel();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    await screen.findByLabelText('Instructions');
    const agentCalls = mockClient.getInboxAgent.mock.calls.length;
    const settingsCalls = mockClient.getInboxAgentSettings.mock.calls.length;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockClient.getInboxAgent.mockImplementationOnce(async () => {
      await gate;
      return {
        models: [{ id: 'model-a', label: 'Model A' }],
        messages: [],
        defaultModelId: 'model-a',
      };
    });
    fireEvent.click(screen.getByText('Can’t find a model?'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    await waitFor(() =>
      expect(mockClient.getInboxAgent).toHaveBeenCalledTimes(agentCalls + 1),
    );
    expect(mockClient.getInboxAgentSettings).toHaveBeenCalledTimes(
      settingsCalls,
    );
    await act(async () => {
      release();
    });
    await waitFor(() =>
      expect(mockClient.getInboxAgentSettings).toHaveBeenCalledTimes(
        settingsCalls + 1,
      ),
    );
  });

  it('stops before reloading settings if the model list request fails', async () => {
    renderPanel();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'local draft' } });
    const settingsCalls = mockClient.getInboxAgentSettings.mock.calls.length;
    mockClient.getInboxAgent.mockRejectedValueOnce({ status: 503 });
    fireEvent.click(screen.getByText('Can’t find a model?'));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh models' }));
    await screen.findByText(/Request failed/);
    expect(mockClient.getInboxAgentSettings).toHaveBeenCalledTimes(
      settingsCalls,
    );
    expect(screen.getByDisplayValue('local draft')).toBeTruthy();
  });

  it('disables manage-bar apply while the settings draft is dirty', async () => {
    (mockClient as unknown as { inboxLearning: unknown }).inboxLearning = {
      listInboxProposals: vi.fn(async () => ({ items: [] })),
      askInboxAgentManager: vi.fn(async () => ({
        kind: 'proposal',
        proposal: {
          id: 'proposal-1',
          settingsRevision: 1,
          operation: 'patch_mode',
          summary: 'Change',
          diffPreview: '',
          expiresAt: Date.now() + 60_000,
        },
      })),
      applyInboxAgentProposal: vi.fn(),
    };
    renderPanel();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const input = await screen.findByLabelText('Manage policies and learning');
    fireEvent.change(input, { target: { value: 'Change' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByTestId('inbox-manage-proposal');
    const apply = screen.getByTestId(
      'inbox-manage-confirm',
    ) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);
    expect(
      screen.getByTestId('inbox-manage-dirty-blocked').textContent,
    ).toContain('Save or discard the settings draft');
  });

  it('clears parent settingsDirty when closing a dirty agent before handoff', async () => {
    const onClose = vi.fn();
    renderPanel(onClose);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Smart processing settings' }),
    );
    const instructions = await screen.findByLabelText('Instructions');
    fireEvent.change(instructions, { target: { value: 'draft' } });
    await waitFor(() =>
      expect(screen.getByText(/Unsaved changes/)).toBeTruthy(),
    );
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const region = screen.getByRole('region', { name: 'Inbox Agent' });
    fireEvent.keyDown(region, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-agent')).toBeNull(),
    );
    await runAskHandoff();
    fireEvent.click(screen.getByTestId('inbox-ask-open-manual'));
    await waitFor(() =>
      expect(screen.queryByTestId('inbox-ask-drawer')).toBeNull(),
    );
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});
