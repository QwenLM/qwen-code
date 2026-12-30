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
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

const mocks = vi.hoisted(() => ({
  workspaceBaseUrl: undefined as string | undefined,
  basePath: '' as string | undefined,
  containerWidth: 1280,
  outerConnection: {
    status: 'connected' as const,
    sessionId: undefined as string | undefined,
    workspaceCwd: '/repo/alpha',
    clientId: 'number-client',
    sessionContext: undefined as { kind: 'standalone' } | undefined,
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
  inboxPrSettings: vi.fn(),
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
  getSnapshot: () => 'available' as const,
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
    capabilities: mocks.outerConnection.capabilities,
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
  useDaemonAvailability: () => 'available',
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

const alphaEvent = {
  id: 'ev-alpha',
  version: 'v1',
  kind: 'turn_completed',
  eventNumber: 123,
  workspaceId: 'ws-a',
  sessionId: 'alpha-session',
  summary: 'Alpha numbered',
  occurredAt: 5,
};
const betaEvent = {
  id: 'ev-beta',
  version: 'v1',
  kind: 'turn_completed',
  eventNumber: 124,
  workspaceId: 'ws-b',
  sessionId: 'beta-session',
  summary: 'Beta numbered',
  occurredAt: 6,
};

function renderPanel(props: Partial<EventInboxPanelProps> = {}) {
  return render(
    <I18nProvider language="en">
      <EventInboxPanel
        includeOtherWorkspaces
        onOpenSession={vi.fn()}
        {...props}
      />
    </I18nProvider>,
  );
}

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
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        },
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}

describe('EventInboxPanel numbered records boundaries', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState(null, '', '/event-inbox');
    mocks.workspaceBaseUrl = undefined;
    mocks.basePath = '';
    mocks.containerWidth = 1280;
    mockScopedSessionsResult.sessions = [];
    mockClient.inboxPrSettings.mockReset().mockRejectedValue(new Error());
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

  it('preserves locked-out mappings without allowing edits or collisions', async () => {
    mockClient.inboxPrSettings.mockResolvedValue(settings);
    renderPanel({ workspaceCwd: '/repo/alpha' });
    fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
    expect(screen.queryByDisplayValue('github.com/team/b')).toBeNull();
    expect(screen.queryByLabelText('− github.com/team/b')).toBeNull();
    expect(screen.queryByRole('option', { name: '/repo/beta' })).toBeNull();
    fireEvent.change(screen.getByLabelText('GitHub'), {
      target: { value: 'github.com/Team/B' },
    });
    expect(save().hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByLabelText('− github.com/Team/B'));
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
    fireEvent.click(screen.getByLabelText('Review PR updates automatically'));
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
    fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
    fireEvent.click(screen.getByLabelText('Review PR updates automatically'));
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
    fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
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
    fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
    fireEvent.click(save());
    await screen.findByText(/Could not save/);
    fireEvent.click(screen.getByTestId('event-inbox-refresh'));
    fireEvent.click(await screen.findByText(/Automated GitHub PR tasks/));
    expect(screen.getByDisplayValue('4')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Maximum concurrent tasks/), {
      target: { value: '5' },
    });
    fireEvent.click(save());
    await screen.findByText(/Saved. Restart/);
    expect(mockClient.inboxPrSettings).toHaveBeenLastCalledWith(
      expect.objectContaining({ revision: 'two', maxConcurrentTasks: 5 }),
    );
  });

  it('filters the numbered list by the locked workspace and refreshes on lock changes', async () => {
    mockClient.requestRest.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ events: [alphaEvent, betaEvent] }),
    });
    const view = renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(screen.queryByText('Beta numbered')).toBeNull();

    const next = Promise.withResolvers<unknown>();
    mockClient.requestRest.mockReturnValueOnce(next.promise);
    view.rerender(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces
          workspaceCwd={undefined}
          onOpenSession={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.queryByText('Alpha numbered')).toBeNull();
    expect(screen.queryByText('Beta numbered')).toBeNull();
    next.resolve({
      ok: true,
      json: async () => ({ events: [alphaEvent, betaEvent] }),
    });
    expect(await screen.findByText('Beta numbered')).toBeTruthy();
    expect(screen.getByText('Alpha numbered')).toBeTruthy();
  });

  it('hides an out-of-workspace exact numbered record immediately when locked', async () => {
    window.history.replaceState(null, '', '/event-inbox?inboxEvent=E124');
    mockClient.getInboxEvent.mockResolvedValue({ event: betaEvent });
    const view = renderPanel({ includeOtherWorkspaces: true });
    expect(await screen.findByText('Beta numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E124' }),
    ).toBeTruthy();

    const next = Promise.withResolvers<unknown>();
    mockClient.getInboxEvent.mockReturnValueOnce(next.promise);
    view.rerender(
      <I18nProvider language="en">
        <EventInboxPanel
          includeOtherWorkspaces={false}
          workspaceCwd="/repo/alpha"
          onOpenSession={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(screen.queryByText('Beta numbered')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Copy number E124' }),
    ).toBeNull();
    next.resolve({ event: betaEvent });
    expect(await screen.findByText(/No matching record/)).toBeTruthy();
    expect(screen.queryByText('Beta numbered')).toBeNull();
    expect(mockClient.getInboxEvent).toHaveBeenCalledWith(
      124,
      expect.any(AbortSignal),
    );
  });

  it('shows an exact numbered record belonging to the locked workspace', async () => {
    window.history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
    mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E123' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy link E123' })).toBeTruthy();
  });

  it('omits copy-link for embedded hosts without URL navigation or page-origin daemon', async () => {
    mockClient.requestRest.mockResolvedValue({
      ok: true,
      json: async () => ({ events: [alphaEvent] }),
    });
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E123' }),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy link E123' })).toBeTruthy();

    cleanup();
    mocks.basePath = undefined;
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E123' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy link E123' })).toBeNull();

    cleanup();
    mocks.basePath = '';
    mocks.workspaceBaseUrl = 'https://remote.example';
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Numbered events' }));
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E123' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy link E123' })).toBeNull();
  });

  it.each([undefined, '/shell'])(
    'leaves host-owned URLs alone with navigation base %s',
    async (basePath) => {
      mocks.basePath = basePath;
      window.history.replaceState(
        null,
        '',
        '/host/event-inbox?inboxEvent=E124',
      );
      mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
      const view = renderPanel();
      const input = screen.getByTestId<HTMLInputElement>('event-inbox-search');
      expect(input.value).toBe('');
      fireEvent.change(input, { target: { value: 'E123' } });
      expect(await screen.findByText('Alpha numbered')).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: 'Copy link E123' }),
      ).toBeNull();
      expect(location.search).toBe('?inboxEvent=E124');
      window.history.replaceState(
        null,
        '',
        '/host/event-inbox?inboxEvent=E125',
      );
      act(() => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(input.value).toBe('E123');
      fireEvent.change(input, { target: { value: '' } });
      expect(location.search).toBe('?inboxEvent=E125');
      window.history.replaceState(null, '', '/host/session/x?inboxEvent=E126');
      view.unmount();
      expect(location.search).toBe('?inboxEvent=E126');
    },
  );

  it('only shares Ask AI sources inside the locked workspace', async () => {
    mocks.basePath = '/shell';
    window.history.replaceState(null, '', '/shell/event-inbox');
    mockClient.getInboxAgent.mockResolvedValue({
      models: [{ id: 'model', label: 'Model' }],
      defaultModelId: 'model',
      messages: [],
    });
    mockClient.analyzeInbox.mockResolvedValue({
      answer: 'Two sources',
      events: [alphaEvent, betaEvent],
      groups: [
        {
          title: 'Sources',
          disposition: 'info',
          reason: 'Two workspaces',
          eventIds: [alphaEvent.id, betaEvent.id],
        },
      ],
    });
    const view = renderPanel({
      workspaceCwd: '/repo/alpha',
      includeOtherWorkspaces: false,
    });
    fireEvent.click(await screen.findByTestId('event-inbox-ask-ai-button'));
    fireEvent.click(screen.getByTestId('inbox-ask-scope-all'));
    fireEvent.change(screen.getByTestId('inbox-ask-input'), {
      target: { value: 'List all events' },
    });
    fireEvent.click(screen.getByTestId('inbox-ask-submit'));
    await screen.findByTestId('inbox-ask-event-ev-alpha');
    expect(screen.getByRole('button', { name: 'Copy link E123' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E124' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy link E124' })).toBeNull();
    view.rerender(
      <I18nProvider language="en">
        <EventInboxPanel includeOtherWorkspaces onOpenSession={vi.fn()} />
      </I18nProvider>,
    );
    expect(screen.getByRole('button', { name: 'Copy link E124' })).toBeTruthy();
  });

  it('omits copy-link on an exact numbered deep link for a remote daemon', async () => {
    window.history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
    mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
    mocks.workspaceBaseUrl = 'https://remote.example';
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Copy number E123' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Copy link E123' })).toBeNull();
  });

  it('writes inboxEvent for typed numbers and keeps other URL state', async () => {
    window.history.replaceState(null, '', '/event-inbox?lang=ja#history');
    mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    fireEvent.change(screen.getByTestId('event-inbox-search'), {
      target: { value: 'E123' },
    });
    await waitFor(() =>
      expect(new URL(location.href).searchParams.get('inboxEvent')).toBe(
        'E123',
      ),
    );
    expect(new URL(location.href).searchParams.get('lang')).toBe('ja');
    expect(location.hash).toBe('#history');
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
  });

  it('clears selected side pane when popstate enters a numbered deep link', async () => {
    mocks.basePath = '/shell';
    mocks.containerWidth = 360;
    mockScopedSessionsResult.sessions = [makeSession({ hasTurnError: true })];
    mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
    window.history.replaceState(null, '', '/shell/event-inbox');
    renderPanel();
    const card = await screen.findByTestId('event-inbox-card');
    fireEvent.click(card);
    expect(
      await screen.findByTestId('event-inbox-narrow-overlay'),
    ).toBeTruthy();
    expect(screen.getByTestId('event-inbox-side-pane')).toBeTruthy();

    window.history.replaceState(
      null,
      '',
      '/shell/event-inbox/?inboxEvent=E123',
    );
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    expect(screen.queryByTestId('event-inbox-narrow-overlay')).toBeNull();
    expect(screen.queryByTestId('event-inbox-side-pane')).toBeNull();
    expect(screen.queryByTestId('event-inbox-card')).toBeNull();
    expect(screen.getByText('Event record · Read only')).toBeTruthy();
  });

  it('keeps a numbered deep link from auto-opening decisions when an agent exists', async () => {
    window.history.replaceState(null, '', '/event-inbox?inboxEvent=E123');
    mockClient.getInboxAgent.mockResolvedValue({
      models: [{ id: 'model', label: 'Model' }],
      messages: [],
    });
    mockClient.getInboxAgentStatus.mockResolvedValue({ mode: 'assist' });
    const cases = Promise.withResolvers<{ items: unknown[] }>();
    mockClient.listInboxCases.mockReturnValueOnce(cases.promise);
    mockClient.getInboxEvent.mockResolvedValue({ event: alphaEvent });
    renderPanel({
      includeOtherWorkspaces: false,
      workspaceCwd: '/repo/alpha',
    });
    expect(await screen.findByText('Alpha numbered')).toBeTruthy();
    await waitFor(() => expect(mockClient.listInboxCases).toHaveBeenCalled());
    await act(async () => {
      cases.resolve({ items: [] });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(screen.queryByRole('region', { name: 'Inbox Agent' })).toBeNull();
    expect(screen.queryByTestId('event-inbox-ask-ai-button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Inbox Agent' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Model settings' })).toBeNull();
  });
});
