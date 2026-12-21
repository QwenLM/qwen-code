// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  DAEMON_APPROVAL_MODES,
  createSidebarMocks,
  installSidebarDomShims,
  sidebarSessionPage,
  useResolvedWebShellSessions,
  useSidebarSessionCatalogQuery,
} from '../../test/sidebarHarness';
import { setLivePresence } from '../../live/live-presence';

const capabilities = {
  qwenCodeVersion: '1.2.3',
  features: [
    'multi_workspace_sessions',
    'workspace_qualified_rest_core',
    'workspace_session_metadata',
    'session_source_metadata',
    'session_organization',
  ],
  workspaces: [
    {
      id: 'primary',
      cwd: '/tmp/project',
      primary: true,
      trusted: true,
      removable: false,
    },
    {
      id: 'secondary',
      cwd: '/tmp/other',
      primary: false,
      trusted: true,
    },
    {
      id: 'live',
      cwd: '/tmp/live',
      primary: false,
      trusted: true,
      kind: 'live' as const,
    },
  ],
};

const mocks = createSidebarMocks({
  connectionCapabilities: capabilities,
});
const {
  workspace,
  refreshSessionCatalogQueries,
  useSessionCatalogQueries,
  loadSession,
} = mocks;

const sessionCatalogController = {
  refreshQueries: refreshSessionCatalogQueries,
  invalidateWorkspace: vi.fn(),
  refreshWorkspace: vi.fn(),
  renamed: vi.fn(),
  toggleSessionPinned: vi.fn(),
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  DAEMON_APPROVAL_MODES,
  useConnection: () => mocks.connection,
  useActions: () => mocks.actions,
  useWorkspace: () => mocks.workspace,
  useWorkspaceActions: () => mocks.workspaceActions,
  useChannels: () => mocks.channels,
  useSessions: (options?: { archiveState?: string; group?: string }) =>
    sidebarSessionPage(mocks, options),
  useStreamingState: () => 'idle',
}));

vi.mock('../../session-catalog/session-catalog-hooks', () => ({
  useWebShellSessions: (options?: {
    enabled?: boolean;
    archiveState?: string;
    group?: string;
  }) => useResolvedWebShellSessions(mocks, options),
  useSessionCatalogController: () => sessionCatalogController,
  useSessionCatalogPolling: () => undefined,
  useSessionCatalogQuery: (
    client: typeof mocks.workspace.client,
    query: { workspaceCwd: string; options?: Record<string, unknown> },
    options: { autoLoad?: boolean; enabled?: boolean },
  ) => useSidebarSessionCatalogQuery(client, query, options),
  useSessionCatalogQueries,
}));

const { I18nProvider } = await import('../../i18n');
const { WebShellSidebar } = await import('./WebShellSidebar');

installSidebarDomShims();

const liveWorkspace: DaemonWorkspaceCapability = {
  id: 'live',
  cwd: '/tmp/live',
  primary: false,
  trusted: true,
  kind: 'live',
};

let root: Root;
let container: HTMLDivElement;

function renderSidebar(options: { mobileOpen?: boolean } = {}) {
  act(() => {
    root.render(
      <I18nProvider language="en">
        <WebShellSidebar
          collapsed={false}
          mobileOpen={options.mobileOpen}
          showLive
          workspaces={capabilities.workspaces}
          onCollapsedChange={() => {}}
          onOpenSettings={() => {}}
          onOpenDaemonStatus={() => {}}
          onOpenScheduledTasks={() => {}}
          onOpenWorkflows={() => {}}
          onOpenGoals={() => {}}
          onOpenSessions={() => {}}
          onOpenSplitView={() => {}}
          onLeaveCurrentStandaloneForDelete={async () => false}
          onNewSession={() => false}
          onLoadSession={loadSession}
          onError={() => {}}
        />
      </I18nProvider>,
    );
  });
}

function setPresence(state: 'starting' | 'listening') {
  act(() => {
    setLivePresence(workspace.client as unknown as DaemonClient, {
      state,
      callId: 'voice-call',
      coordinator: {
        workspaceCwd: liveWorkspace.cwd,
        sessionId: 'voice-session',
      },
    });
  });
}

function findVoiceRow(): HTMLElement | undefined {
  return Array.from(
    container.querySelectorAll<HTMLElement>('[class*="sessionRow"]'),
  ).find((row) => row.textContent?.includes('Voice chat'));
}

beforeEach(() => {
  mocks.connection.capabilities = capabilities;
  mocks.workspace.capabilities = capabilities;
  setLivePresence(workspace.client as unknown as DaemonClient, undefined);
  window.localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  setLivePresence(workspace.client as unknown as DaemonClient, undefined);
  container.remove();
  document.body.replaceChildren();
});

describe('WebShellSidebar liveStarting status dot suppression', () => {
  it.each([
    [{ hasActivePrompt: true }, 'sessionStatusDotRunning'],
    [{ hasRunningBackgroundTasks: true }, 'sessionBackgroundRunning'],
  ] as const)(
    'suppresses the status dot in desktop hover, details dialog, and mobile action sheet while voice is starting (%s)',
    async (flags, dotClass) => {
      const voiceSession: DaemonSessionSummary = {
        sessionId: 'voice-session',
        workspaceCwd: liveWorkspace.cwd,
        displayName: 'Voice chat',
        sourceType: 'qwen-live',
        sourceId: 'realtime_voice:voice-call',
        ...flags,
      };
      workspace.client.workspaceByCwd.mockImplementation((cwd: string) => ({
        listWorkspaceSessions: async () =>
          cwd === liveWorkspace.cwd ? [voiceSession] : [],
        listSessionGroups: vi.fn().mockResolvedValue({ groups: [] }),
        workspaceChannelTypes: vi.fn().mockResolvedValue([]),
        workspaceChannels: vi
          .fn()
          .mockResolvedValue({ revision: '0', instances: {} }),
      }));

      // 1. Desktop hover popover
      setPresence('starting');
      renderSidebar();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const voiceRow = findVoiceRow();
      expect(voiceRow).toBeDefined();
      expect(useSessionCatalogQueries).toHaveBeenCalledWith(
        expect.anything(),
        [
          expect.objectContaining({
            workspaceCwd: '/tmp/other',
            options: expect.objectContaining({ group: 'pinned' }),
          }),
        ],
        expect.objectContaining({ enabled: true }),
      );
      expect(useSessionCatalogQueries).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.arrayContaining([
          expect.objectContaining({ workspaceCwd: liveWorkspace.cwd }),
        ]),
        expect.anything(),
      );
      await act(async () => {
        voiceRow!.dispatchEvent(new Event('pointerover', { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 350));
      });
      const hoverDialog = document.querySelector('[role="dialog"]');
      expect(hoverDialog?.textContent).toContain('Preparing voice chat');
      expect(
        hoverDialog?.querySelector('[class*="sessionDetailsStatusDot"]'),
      ).toBeNull();
      expect(
        hoverDialog?.querySelector('svg.lucide-radio-tower'),
      ).not.toBeNull();

      // Control: once voice connects, the status dot reappears.
      setPresence('listening');
      expect(hoverDialog?.textContent).not.toContain('Preparing voice chat');
      expect(
        hoverDialog?.querySelector(
          `[class*="sessionDetailsStatusDot"] [class*="${dotClass}"]`,
        ),
      ).not.toBeNull();
      expect(hoverDialog?.querySelector('svg.lucide-radio-tower')).toBeNull();

      // 2. Desktop Session details dialog
      setPresence('starting');
      const moreButton = findVoiceRow()?.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      );
      expect(moreButton).not.toBeNull();
      await act(async () => {
        moreButton!.dispatchEvent(
          new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
          }),
        );
        moreButton!.click();
        await Promise.resolve();
      });
      const detailsItem = Array.from(
        document.querySelectorAll<HTMLElement>('[role="menuitem"]'),
      ).find((el) => el.textContent?.trim() === 'Session details');
      expect(detailsItem).toBeDefined();
      await act(async () => {
        detailsItem!.click();
        await Promise.resolve();
      });
      const detailsDialog = document.querySelector(
        '[data-web-shell-session-details-dialog]',
      );
      expect(detailsDialog?.textContent).toContain('Preparing voice chat');
      expect(
        detailsDialog?.querySelector('[class*="sessionDetailsStatusDot"]'),
      ).toBeNull();
      expect(
        detailsDialog?.querySelector('svg.lucide-radio-tower'),
      ).not.toBeNull();

      setPresence('listening');
      expect(
        detailsDialog?.querySelector(
          `[class*="sessionDetailsStatusDot"] [class*="${dotClass}"]`,
        ),
      ).not.toBeNull();
      expect(detailsDialog?.querySelector('svg.lucide-radio-tower')).toBeNull();

      // 3. Mobile action sheet
      setPresence('starting');
      renderSidebar({ mobileOpen: true });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const mobileMore = findVoiceRow()?.querySelector<HTMLButtonElement>(
        'button[aria-label="More actions"]',
      );
      expect(mobileMore).not.toBeNull();
      await act(async () => {
        mobileMore!.click();
        await Promise.resolve();
      });
      const sheet = document.querySelector(
        '[data-web-shell-session-action-sheet]',
      );
      expect(sheet).not.toBeNull();
      expect(sheet?.textContent).toContain('Preparing voice chat');
      expect(
        sheet?.querySelector('[class*="sessionDetailsStatusDot"]'),
      ).toBeNull();
      expect(sheet?.querySelector('svg.lucide-radio-tower')).not.toBeNull();

      setPresence('listening');
      expect(sheet?.textContent).not.toContain('Preparing voice chat');
      expect(
        sheet?.querySelector(
          `[class*="sessionDetailsStatusDot"] [class*="${dotClass}"]`,
        ),
      ).not.toBeNull();
      expect(sheet?.querySelector('svg.lucide-radio-tower')).toBeNull();
    },
  );
});
