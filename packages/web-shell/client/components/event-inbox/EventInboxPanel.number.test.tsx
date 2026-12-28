// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

const mocks = vi.hoisted(() => ({
  workspaceBaseUrl: undefined as string | undefined,
  navigationEnabled: true,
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
  sessions: [],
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
    mocks.navigationEnabled ? { basePath: '/agentic-code' } : undefined,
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

class MockResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [
        {
          target,
          contentRect: { width: 1280, height: 800 } as DOMRectReadOnly,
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
    mocks.navigationEnabled = true;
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
    mocks.navigationEnabled = false;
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
    mocks.navigationEnabled = true;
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
});
