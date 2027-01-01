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
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

const mocks = vi.hoisted(() => ({
  workspaceBaseUrl: undefined as string | undefined,
  basePath: '' as string | undefined,
  containerWidth: 1280,
  availability: 'available' as 'available' | 'unavailable',
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'pr-client',
    sessionContext: undefined as { kind: 'standalone' } | undefined,
    capabilities: {
      workspaceCwd: '/repo/alpha',
      workspaces: [
        { id: 'ws-a', cwd: '/repo/alpha', primary: true, trusted: true },
        { id: 'ws-b', cwd: '/repo/beta', primary: false, trusted: true },
      ],
      inboxPrTasksAvailable: true,
      features: ['session_live_state'],
    },
  },
  workspaceCapabilities: undefined as Record<string, unknown> | undefined,
}));

const mockClient = {
  inboxPrSettings: vi.fn(),
  getInboxPrTasks: vi.fn(),
  getInboxPrReport: vi.fn(),
  getInboxPrUsage: vi.fn(),
  getInboxAgent: vi.fn(),
  getInboxEvent: vi.fn(),
  getInboxAgentSettings: vi.fn(),
  getInboxAgentStatus: vi.fn(),
  listInboxCases: vi.fn(),
  analyzeInbox: vi.fn(),
  requestRest: vi.fn(),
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
const mockAvailabilityController = {
  getSnapshot: () => mocks.availability,
};
const mockCatalogController = { refreshWorkspace: vi.fn() };
const mockLiveStateCoverage = { isEnabled: () => true };
const mockReloadStatus = vi.fn();
const mockReloadScoped = vi.fn();
const mockReloadOther = vi.fn();
const mockStatusResult = {
  report: undefined,
  loading: false,
  reload: mockReloadStatus,
};
const mockSettingsResult = { status: undefined, settings: [] };
const mockSessionResult = {
  connection: {
    status: 'disconnected' as const,
    sessionId: undefined,
    sessionArchived: false,
  },
};
const mockScopedSessionsResult = {
  sessions: [] as DaemonSessionSummary[],
  stale: false,
  loading: false,
  error: null,
  reload: mockReloadScoped,
};
const mockOtherSessionsResult = {
  sessions: [],
  notReadyCwds: [],
  reload: mockReloadOther,
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useConnection: () => mocks.outerConnection,
  useWorkspace: () => ({
    capabilities: (mocks.workspaceCapabilities ??
      mocks.outerConnection
        .capabilities) as typeof mocks.outerConnection.capabilities,
    client: mockClient,
    baseUrl: mocks.workspaceBaseUrl,
  }),
  useActions: () => mockActions,
  useStatusReport: () => mockStatusResult,
  useSettings: () => mockSettingsResult,
  useSession: () => mockSessionResult,
  DaemonSessionProvider: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock('../../navigation', () => ({
  useWebShellNavigation: () =>
    mocks.basePath === undefined ? undefined : { basePath: mocks.basePath },
}));

vi.mock('../../daemon/availability-context.js', () => ({
  useDaemonAvailability: () => mocks.availability,
  useDaemonAvailabilityController: () => mockAvailabilityController,
}));

vi.mock('../../daemon/session/session-event-stream.js', () => ({
  useSuspendDaemonSessionEventStream: () => {},
}));

vi.mock('../../hooks/useScopedSessions', () => ({
  useScopedSessions: () => mockScopedSessionsResult,
}));

vi.mock('../../hooks/useOtherWorkspaceSessions', () => ({
  useOtherWorkspaceSessions: () => mockOtherSessionsResult,
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useSessionCatalogController: () => mockCatalogController,
  useWorkspaceLiveStateCoverage: () => mockLiveStateCoverage,
}));

vi.mock('../ChatPane', () => ({
  ChatPane: () => <div data-testid="mock-chat-pane" />,
}));

import { EventInboxPanel, type EventInboxPanelProps } from './EventInboxPanel';

function panelElement(props: Partial<EventInboxPanelProps> = {}) {
  return (
    <I18nProvider language="en">
      <EventInboxPanel
        includeOtherWorkspaces
        onOpenSession={vi.fn()}
        {...props}
      />
    </I18nProvider>
  );
}

function renderPanel(props: Partial<EventInboxPanelProps> = {}) {
  return render(panelElement(props));
}

function setWorkspaces(workspaces: Record<string, unknown>[]) {
  (
    mocks.outerConnection.capabilities as {
      workspaces: Record<string, unknown>[];
    }
  ).workspaces = workspaces;
}

const defaultWorkspaces = [
  {
    id: 'ws-a',
    cwd: '/repo/alpha',
    primary: true,
    trusted: true,
    workspaceGeneration: 'a1',
  },
  {
    id: 'ws-b',
    cwd: '/repo/beta',
    primary: false,
    trusted: true,
    workspaceGeneration: 'b1',
  },
];

function makeSession(
  overrides: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId: 'sess-local',
    displayName: 'Local failure',
    workspaceCwd: '/repo/alpha',
    updatedAt: '2026-12-14T10:00:00.000Z',
    hasActivePrompt: false,
    ...overrides,
  };
}

class MockResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [
        {
          target,
          contentRect: {
            width: mocks.containerWidth,
            height: 800,
          } as DOMRectReadOnly,
          borderBoxSize: [{ inlineSize: mocks.containerWidth, blockSize: 800 }],
          contentBoxSize: [
            { inlineSize: mocks.containerWidth, blockSize: 800 },
          ],
          devicePixelContentBoxSize: [
            { inlineSize: mocks.containerWidth, blockSize: 800 },
          ],
        },
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

describe('EventInboxPanel PR settings and tasks', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/event-inbox');
    mocks.workspaceBaseUrl = undefined;
    mocks.basePath = '';
    mocks.containerWidth = 1280;
    mocks.availability = 'available';
    mocks.outerConnection.capabilities.inboxPrTasksAvailable = true;
    mocks.workspaceCapabilities = undefined;
    mockScopedSessionsResult.sessions = [];
    setWorkspaces(defaultWorkspaces);
    mockClient.inboxPrSettings.mockReset().mockRejectedValue(new Error());
    mockClient.getInboxPrTasks
      .mockReset()
      .mockReturnValue(new Promise(() => {}));
    mockClient.getInboxPrReport.mockReset();
    mockClient.getInboxPrUsage.mockReset();
    mockClient.getInboxAgent.mockReset();
    mockClient.getInboxAgent.mockResolvedValue(undefined);
    mockClient.getInboxEvent.mockReset();
    mockClient.getInboxAgentSettings.mockReset();
    mockClient.getInboxAgentStatus.mockReset();
    mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'off' });
    mockClient.listInboxCases.mockReset();
    mockClient.requestRest.mockReset();
    vi.stubGlobal('ResizeObserver', MockResizeObserver);
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  const settings = {
    enabled: true,
    revision: 'one',
    modelServiceId: 'flash',
    models: ['flash'],
    repositories: { 'github.com/team/a': 'ws-a', 'github.com/team/b': 'ws-b' },
    maxConcurrentTasks: 1,
  };
  const save = () => screen.getByText('Save for next daemon start');

  const prTaskBase = {
    repository: 'acme/tools',
    action: 'review',
    modelServiceId: 'flash',
    state: 'succeeded',
    headSha: 'a'.repeat(40),
  };
  const prTask = (workspaceId: string, prNumber: number, taskId: string) => ({
    ...prTaskBase,
    workspaceId,
    prNumber,
    taskId,
  });

  it('preserves locked-out mappings without allowing edits or collisions', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    renderPanel({ workspaceCwd: '/repo/alpha' });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    expect(screen.queryByDisplayValue('github.com/team/b')).toBeNull();
    expect(
      screen.queryByRole('button', { name: /github\.com\/team\/b/ }),
    ).toBeNull();
    expect(screen.queryByRole('option', { name: '/repo/beta' })).toBeNull();
    fireEvent.change(screen.getByLabelText('GitHub repository'), {
      target: { value: 'github.com/Team/B' },
    });
    expect(save().hasAttribute('disabled')).toBe(true);
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Remove mapping 1 (github.com/Team/B)',
      }),
    );
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '3' },
    });
    fireEvent.click(save());
    expect(mockClient.inboxPrSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: true,
        maxConcurrentTasks: 3,
        repositories: { 'github.com/team/b': 'ws-b' },
      }),
    );
    await screen.findByText(/Saved. Restart/);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(save());
    await screen.findByText(/Saved. Restart/);
    expect(mockClient.inboxPrSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        enabled: false,
        repositories: settings.repositories,
      }),
    );
  });

  it('does not treat an unknown mapping as a trusted locked-out workspace', async () => {
    mockClient.inboxPrSettings.mockResolvedValue({
      ...settings,
      repositories: { 'github.com/team/b': 'unknown' },
    });
    renderPanel({ workspaceCwd: '/repo/alpha' });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    expect(
      screen.getByText('github.com/team/b — unknown · Unavailable'),
    ).toBeTruthy();
    expect(
      screen.getByRole('button', {
        name: 'Remove mapping 1 (github.com/team/b)',
      }),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'This mapping points to an unavailable workspace. Remove it to save.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(save().hasAttribute('disabled')).toBe(true);
  });

  it('keeps drafts on session updates and ignores a late refresh from another lock', async () => {
    let finish!: (value: typeof settings) => void;
    mockClient.inboxPrSettings
      .mockResolvedValueOnce(settings)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValue({ ...settings, maxConcurrentTasks: 6 });
    const panel = (workspaceCwd: string) => (
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces={false}
          workspaceCwd={workspaceCwd}
          onOpenSession={vi.fn()}
        />
      </I18nProvider>
    );
    const view = render(panel('/repo/alpha'));
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '3' },
    });
    mockScopedSessionsResult.sessions = [makeSession()];
    view.rerender(panel('/repo/alpha'));
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue('3')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    view.rerender(panel('/repo/beta'));
    await screen.findByDisplayValue('6');
    await act(async () => finish(settings));
    expect(screen.getByDisplayValue('6')).toBeTruthy();
    expect(screen.getByDisplayValue('github.com/team/b')).toBeTruthy();
    expect(screen.queryByDisplayValue('github.com/team/a')).toBeNull();
  });

  it('reloads the PR settings revision on explicit refresh after a conflict', async () => {
    const latest = { ...settings, revision: 'two', maxConcurrentTasks: 4 };
    mockClient.inboxPrSettings
      .mockResolvedValueOnce(settings)
      .mockRejectedValueOnce(new Error('409'))
      .mockResolvedValue(latest);
    renderPanel();
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    fireEvent.click(save());
    await screen.findByText(/Could not save/);
    fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    await waitFor(() => expect(screen.getByDisplayValue('4')).toBeTruthy());
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    fireEvent.click(save());
    await screen.findByText(/Saved. Restart/);
    expect(mockClient.inboxPrSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: 'two', maxConcurrentTasks: 5 }),
    );
  });

  it('keeps an unsaved settings draft and open disclosure across Inbox refresh', async () => {
    let finishRefresh!: (value: typeof settings) => void;
    mockClient.inboxPrSettings
      .mockResolvedValueOnce(settings)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finishRefresh = resolve;
        }),
      );
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    const summary = await screen.findByText('Automated GitHub PR settings');
    fireEvent.click(summary);
    const details = summary.closest('details')!;
    expect(details.open).toBe(true);
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    await waitFor(() =>
      expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(2),
    );
    await act(async () => {
      finishRefresh({ ...settings, revision: 'two', maxConcurrentTasks: 6 });
    });
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    expect(screen.queryByDisplayValue('6')).toBeNull();
    expect(
      screen.getByText('Automated GitHub PR settings').closest('details'),
    ).toBe(details);
    expect(details.open).toBe(true);
  });

  it('hides task sections but keeps settings when task routes are unavailable', async () => {
    mocks.outerConnection.capabilities.inboxPrTasksAvailable = false;
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    expect(screen.getByLabelText('GitHub repository')).toBeTruthy();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    expect(mockClient.getInboxPrTasks).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByTestId('event-inbox-empty')).toBeTruthy(),
    );
  });

  it('hides PR settings and tasks outside the unfiltered Inbox list', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    mockClient.requestRest.mockResolvedValue({
      ok: true,
      json: async () => ({ events: [] }),
    });
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    const summary = await screen.findByText('Automated GitHub PR settings');
    expect(summary.closest('[hidden]')).toBeNull();
    expect(
      await screen.findByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    expect(summary.closest('[hidden]')).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    await waitFor(() =>
      expect(
        screen.getByRole('heading', {
          name: 'Automated GitHub PR tasks · alpha',
        }),
      ).toBeTruthy(),
    );

    const search = screen.getByTestId('event-inbox-search');
    fireEvent.change(search, { target: { value: 'alpha' } });
    expect(summary.closest('[hidden]')).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    fireEvent.change(search, { target: { value: '' } });
    await waitFor(() => expect(summary.closest('[hidden]')).toBeNull());

    fireEvent.click(screen.getByTestId('event-inbox-filter-pr'));
    expect(summary.closest('[hidden]')).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    fireEvent.click(screen.getByTestId('event-inbox-filter-all'));
    await waitFor(() => expect(summary.closest('[hidden]')).toBeNull());

    fireEvent.change(screen.getByTestId('event-inbox-binding'), {
      target: { value: 'exclude' },
    });
    expect(summary.closest('[hidden]')).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    fireEvent.change(screen.getByTestId('event-inbox-binding'), {
      target: { value: 'all' },
    });
    await waitFor(() => expect(summary.closest('[hidden]')).toBeNull());

    fireEvent.click(screen.getByTestId('event-inbox-tab-all'));
    expect(summary.closest('[hidden]')).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    await waitFor(() => expect(summary.closest('[hidden]')).toBeNull());
  });

  it('keeps an unsaved PR settings draft across list controls', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    fireEvent.click(screen.getByTestId('event-inbox-tab-all'));
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    const search = screen.getByTestId('event-inbox-search');
    fireEvent.change(search, { target: { value: 'alpha' } });
    fireEvent.change(search, { target: { value: '' } });
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-filter-pr'));
    fireEvent.click(screen.getByTestId('event-inbox-filter-all'));
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(1);
  });

  it('keeps an unsaved PR settings draft across availability blips', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    const view = renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    mocks.availability = 'unavailable';
    view.rerender(
      panelElement({
        workspaceCwd: '/repo/alpha',
        includeOtherWorkspaces: false,
      }),
    );
    expect(
      screen.getByText('Automated GitHub PR settings').closest('[hidden]'),
    ).not.toBeNull();
    mocks.availability = 'available';
    view.rerender(
      panelElement({
        workspaceCwd: '/repo/alpha',
        includeOtherWorkspaces: false,
      }),
    );
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(1);
  });

  it('hides PR settings when the locked workspace is ineligible', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    for (const workspace of [
      {
        id: 'ws-ssh',
        cwd: '/repo/ssh',
        primary: true,
        trusted: true,
        ssh: { host: 'remote', directory: '/' },
      },
      {
        id: 'ws-untrusted',
        cwd: '/repo/untrusted',
        primary: true,
        trusted: false,
      },
    ]) {
      setWorkspaces([workspace]);
      const view = renderPanel({
        workspaceCwd: workspace.cwd,
        includeOtherWorkspaces: false,
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByText('Automated GitHub PR settings')).toBeNull();
      expect(
        screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
      ).toBeNull();
      expect(mockClient.inboxPrSettings).not.toHaveBeenCalled();
      view.unmount();
      cleanup();
    }
  });

  it('reloads PR settings when the scheduler refresh button is used', async () => {
    const latest = { ...settings, revision: 'two', maxConcurrentTasks: 4 };
    mockClient.inboxPrSettings
      .mockResolvedValueOnce(settings)
      .mockRejectedValueOnce(new Error('409'))
      .mockResolvedValue(latest);
    let wsACalls = 0;
    mockClient.getInboxPrTasks.mockImplementation(
      async (workspaceId: string) => {
        if (workspaceId !== 'ws-a') return [];
        wsACalls += 1;
        return wsACalls === 1
          ? [prTask('ws-a', 42, 'task-a')]
          : [prTask('ws-a', 42, 'task-a'), prTask('ws-a', 43, 'task-b')];
      },
    );
    mockClient.getInboxAgent.mockResolvedValue({
      models: [{ id: 'model', label: 'Model' }],
      messages: [],
    });
    mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'off' });
    mockClient.listInboxCases.mockResolvedValue({ items: [] });
    mockClient.getInboxAgentSettings.mockRejectedValue(
      new Error('unavailable'),
    );
    renderPanel();
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    fireEvent.click(screen.getByText('Automated GitHub PR settings'));
    fireEvent.click(save());
    await screen.findByText(/Could not save/);
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(2);
    fireEvent.click(
      await screen.findByRole('button', { name: 'Model settings' }),
    );
    const agent = await screen.findByTestId('event-inbox-agent');
    const refresh = within(agent).getByRole('button', { name: 'Refresh' });
    await waitFor(() => expect(refresh.hasAttribute('disabled')).toBe(false));
    fireEvent.click(refresh);
    await waitFor(() =>
      expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(3),
    );
    expect(mockClient.inboxPrSettings.mock.calls[2]).toEqual([]);
    expect(await screen.findByDisplayValue('4')).toBeTruthy();
    expect(await screen.findByText('acme/tools #43')).toBeTruthy();
    expect(wsACalls).toBe(2);
  });

  it('ignores unrelated catalog changes but resets on scoped generation change', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    const view = renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    fireEvent.click(await screen.findByText('Automated GitHub PR settings'));
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(1);
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(1);

    setWorkspaces([
      defaultWorkspaces[0]!,
      { ...defaultWorkspaces[1]!, workspaceGeneration: 'b2' },
      {
        id: 'ws-c',
        cwd: '/repo/gamma',
        primary: false,
        trusted: true,
        workspaceGeneration: 'c1',
      },
      {
        id: 'ws-live',
        cwd: '/live/Conversations',
        primary: false,
        trusted: true,
        kind: 'live',
      },
    ]);
    view.rerender(
      panelElement({
        workspaceCwd: '/repo/alpha',
        includeOtherWorkspaces: false,
      }),
    );
    expect(screen.getByDisplayValue('5')).toBeTruthy();
    expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(1);
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(1);

    setWorkspaces([
      { ...defaultWorkspaces[0]!, workspaceGeneration: 'a2' },
      defaultWorkspaces[1]!,
    ]);
    view.rerender(
      panelElement({
        workspaceCwd: '/repo/alpha',
        includeOtherWorkspaces: false,
      }),
    );
    await waitFor(() =>
      expect(mockClient.inboxPrSettings).toHaveBeenCalledTimes(2),
    );
    expect(await screen.findByDisplayValue('1')).toBeTruthy();
    expect(screen.queryByDisplayValue('5')).toBeNull();
    await waitFor(() =>
      expect(
        mockClient.getInboxPrTasks.mock.calls.filter(
          ([workspaceId]) => workspaceId === 'ws-a',
        ),
      ).toHaveLength(2),
    );
  });

  it('queries only eligible in-scope workspaces and labels task sections', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockScopedSessionsResult.sessions = [
      makeSession({
        sessionId: 'sess-a',
        workspaceCwd: '/repo/alpha',
        hasTurnError: true,
      }),
      makeSession({
        sessionId: 'sess-b',
        workspaceCwd: '/repo/beta',
        hasTurnError: true,
      }),
    ];
    mockClient.getInboxPrTasks.mockImplementation(
      async (workspaceId: string) => [
        prTask(
          workspaceId,
          workspaceId === 'ws-a' ? 42 : 43,
          `task-${workspaceId}`,
        ),
      ],
    );
    setWorkspaces([
      { ...defaultWorkspaces[0]!, workspaceGeneration: 'a1' },
      { ...defaultWorkspaces[1]!, workspaceGeneration: 'b1' },
      {
        id: 'ws-c',
        cwd: '/repo/ssh',
        primary: false,
        trusted: true,
        ssh: { host: 'host', directory: '/dir' },
      },
      {
        id: 'ws-d',
        cwd: '/repo/untrusted',
        primary: true,
        trusted: false,
      },
      {
        id: 'ws-live',
        cwd: '/live/Conversations',
        primary: false,
        trusted: true,
        kind: 'live',
      },
      {
        id: 'ws-scratch',
        cwd: '/repo/scratch',
        primary: false,
        trusted: true,
        inboxPrEligible: false,
      },
    ]);
    const view = renderPanel({ includeOtherWorkspaces: false });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    expect(screen.queryByText('acme/tools #43')).toBeNull();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();

    view.rerender(panelElement({ includeOtherWorkspaces: true }));
    expect(await screen.findByText('acme/tools #43')).toBeTruthy();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · beta',
      }),
    ).toBeTruthy();
    expect(
      new Set(mockClient.getInboxPrTasks.mock.calls.map(([id]) => id)),
    ).toEqual(new Set(['ws-a', 'ws-b']));

    fireEvent.click(screen.getByText('Automated GitHub PR settings'));
    const mapping = screen.getByRole('group', { name: 'Mapping 1' });
    expect(
      within(mapping)
        .getAllByRole('option')
        .map((option) => (option as HTMLOptionElement).value),
    ).toEqual(['', 'ws-a', 'ws-b']);
    expect(screen.queryByRole('option', { name: '/repo/ssh' })).toBeNull();
    expect(
      screen.queryByRole('option', { name: '/repo/untrusted' }),
    ).toBeNull();
    expect(
      screen.queryByRole('option', { name: '/live/Conversations' }),
    ).toBeNull();
    expect(screen.queryByRole('option', { name: '/repo/scratch' })).toBeNull();

    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/beta' },
    });
    expect(
      screen.getByText('acme/tools #42').closest('[hidden]'),
    ).not.toBeNull();
    expect(screen.getByText('acme/tools #43').closest('[hidden]')).toBeNull();
    expect(
      screen.queryByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeNull();
  });

  it('disambiguates task section headings for workspaces sharing a basename', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    setWorkspaces([
      { id: 'ws-one', cwd: '/one/api', primary: true, trusted: true },
      { id: 'ws-two', cwd: '/two/api', primary: false, trusted: true },
    ]);
    mockClient.getInboxPrTasks.mockImplementation(
      async (workspaceId: string) => [
        prTask(
          workspaceId,
          workspaceId === 'ws-one' ? 1 : 2,
          `task-${workspaceId}`,
        ),
      ],
    );
    renderPanel({ includeOtherWorkspaces: true });
    expect(await screen.findByText('acme/tools #1')).toBeTruthy();
    expect(await screen.findByText('acme/tools #2')).toBeTruthy();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · api (one)',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · api (two)',
      }),
    ).toBeTruthy();
  });

  it('keeps an open task report when the workspace filter changes', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockScopedSessionsResult.sessions = [
      makeSession({
        sessionId: 'sess-a',
        workspaceCwd: '/repo/alpha',
        hasTurnError: true,
      }),
      makeSession({
        sessionId: 'sess-b',
        workspaceCwd: '/repo/beta',
        hasTurnError: true,
      }),
    ];
    mockClient.getInboxPrTasks.mockImplementation(
      async (workspaceId: string) => [
        prTask(
          workspaceId,
          workspaceId === 'ws-a' ? 1 : 2,
          workspaceId === 'ws-a' ? 'ta' : 'tb',
        ),
      ],
    );
    mockClient.getInboxPrReport.mockImplementation(
      async (workspaceId: string, taskId: string) =>
        `report-${workspaceId}-${taskId}`,
    );
    renderPanel({ includeOtherWorkspaces: true });
    expect(
      await screen.findByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole('heading', {
        name: 'Automated GitHub PR tasks · beta',
      }),
    ).toBeTruthy();
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getAllByRole('button', { name: 'View report' })[0]!);
    expect(await screen.findByText('report-ws-a-ta')).toBeTruthy();
    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/alpha' },
    });
    expect(screen.getByText('report-ws-a-ta')).toBeTruthy();
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(2);
    expect(
      screen.queryByRole('heading', {
        name: 'Automated GitHub PR tasks · beta',
      }),
    ).toBeNull();
  });

  it('keeps an open task report across tab switches without refetching', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    mockClient.getInboxPrReport.mockResolvedValue('report text');
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'View report' }));
    expect(await screen.findByText('report text')).toBeTruthy();
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTestId('event-inbox-tab-resolved'));
    expect(screen.getByText('report text')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    expect(screen.getByText('report text')).toBeTruthy();
    expect(mockClient.getInboxPrTasks).toHaveBeenCalledTimes(1);
  });

  it('hides PR panels for an exact numbered event deep link and restores them', async () => {
    window.history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    mockClient.getInboxEvent.mockResolvedValue({
      event: {
        id: 'ev-alpha',
        version: 'v1',
        kind: 'turn_completed',
        eventNumber: 123,
        workspaceId: 'ws-a',
        sessionId: 'alpha-session',
        summary: 'Exact record',
        occurredAt: 5,
      },
    });
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(await screen.findByText('Exact record')).toBeTruthy();
    expect(
      screen.getByText('Automated GitHub PR settings').closest('[hidden]'),
    ).not.toBeNull();
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    act(() => {
      window.history.replaceState(null, '', '/event-inbox');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await waitFor(() =>
      expect(
        screen.getByText('Automated GitHub PR settings').closest('[hidden]'),
      ).toBeNull(),
    );
    expect(
      await screen.findByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();
  });

  it('suppresses the empty inbox placeholder when PR tasks are present', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
    expect(
      screen
        .getByText('Automated GitHub PR settings')
        .closest('[data-inbox-pr]'),
    ).not.toBeNull();
  });

  it('restores the empty placeholder when the workspace filter selects one without PR tasks', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockScopedSessionsResult.sessions = [
      makeSession({
        sessionId: 'sess-a',
        workspaceCwd: '/repo/alpha',
        hasActivePrompt: true,
      }),
      makeSession({
        sessionId: 'sess-b',
        workspaceCwd: '/repo/beta',
        hasActivePrompt: true,
      }),
    ];
    mockClient.getInboxPrTasks.mockImplementation(
      async (workspaceId: string) =>
        workspaceId === 'ws-a' ? [prTask('ws-a', 42, 'task-a')] : [],
    );
    renderPanel({ includeOtherWorkspaces: true });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/beta' },
    });
    expect(screen.getByTestId('event-inbox-empty')).toBeTruthy();
    expect(
      screen.getByText('acme/tools #42').closest('[hidden]'),
    ).not.toBeNull();
    fireEvent.change(screen.getByTestId('event-inbox-workspace-filter'), {
      target: { value: '/repo/alpha' },
    });
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
  });

  it('restores the empty placeholder when a later refresh returns no PR tasks', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks
      .mockResolvedValueOnce([prTask('ws-a', 42, 'task-a')])
      .mockResolvedValue([]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
    fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    await waitFor(() =>
      expect(screen.queryByText('acme/tools #42')).toBeNull(),
    );
    await waitFor(() =>
      expect(screen.getByTestId('event-inbox-empty')).toBeTruthy(),
    );
  });

  it('restores the empty placeholder in hidden-panel views while PR tasks exist', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(await screen.findByText('acme/tools #42')).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
    fireEvent.click(screen.getByTestId('event-inbox-tab-resolved'));
    expect(screen.getByTestId('event-inbox-empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('event-inbox-tab-inbox'));
    await waitFor(() =>
      expect(screen.queryByTestId('event-inbox-empty')).toBeNull(),
    );
  });

  it('allows task sections when the capability field is omitted', async () => {
    delete (
      mocks.outerConnection.capabilities as {
        inboxPrTasksAvailable?: boolean;
      }
    ).inboxPrTasksAvailable;
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    expect(
      await screen.findByRole('heading', {
        name: 'Automated GitHub PR tasks · alpha',
      }),
    ).toBeTruthy();
    expect(mockClient.getInboxPrTasks).toHaveBeenCalled();
  });

  it('falls back to workspace capabilities for task availability', async () => {
    delete (
      mocks.outerConnection.capabilities as {
        inboxPrTasksAvailable?: boolean;
      }
    ).inboxPrTasksAvailable;
    mocks.workspaceCapabilities = {
      ...mocks.outerConnection.capabilities,
      inboxPrTasksAvailable: false,
    };
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    mockClient.getInboxPrTasks.mockResolvedValue([
      prTask('ws-a', 42, 'task-a'),
    ]);
    renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    await waitFor(() => expect(mockClient.inboxPrSettings).toHaveBeenCalled());
    expect(
      screen.queryByRole('heading', { name: /Automated GitHub PR tasks/ }),
    ).toBeNull();
    expect(mockClient.getInboxPrTasks).not.toHaveBeenCalled();
  });
});
