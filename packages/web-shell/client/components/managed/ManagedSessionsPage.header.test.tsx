// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import { ManagedGatewayContext } from './ManagedStandaloneSidebar';
import { ManagedSessionsPage } from './ManagedSessionsPage';
import pageStyles from './ManagedSessionsPage.module.css';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
} from './managed-agent-provider';
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
  openManagedHeaderMenu,
} from './managed-sessions-page.test-helpers';
import {
  diagnosticContext,
  diagnosticResources,
  diagnosticStats,
  diagnosticTrace,
} from './managed-diagnostics.test-fixtures';
import { sideQueryContext } from './managed-side-query.test-fixtures';

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({ capabilities: { features: [] } }),
  isAgentTool: () => false,
}));

vi.mock('../MessageList', () => ({
  MessageList: () => <div data-testid="mock-message-list" />,
}));

vi.mock('../ChatEditor', async () => {
  const { forwardRef } = await import('react');
  return {
    ChatEditor: forwardRef(() => <div data-testid="mock-chat-editor" />),
  };
});

const HASH_WORKSPACE_ID = `workspace-${'a'.repeat(64)}`;

function makeProvider(
  summary: ManagedAgentSessionSummary,
  overrides: Partial<ManagedAgentProvider> = {},
): ManagedAgentProvider {
  return {
    storageKey: 'managed-header-test',
    canCancel: true,
    listSessions: vi.fn().mockResolvedValue({ sessions: [summary] }),
    getSession: vi.fn().mockResolvedValue(summary),
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript(summary.sessionId)),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
    queryCancelOperation: vi.fn(),
    ...overrides,
  };
}

describe('ManagedSessionsPage unified ChatContextHeader & more actions consolidation', () => {
  let root: Root;
  let container: HTMLDivElement;
  let portal: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    portal = document.createElement('div');
    document.body.append(container, portal);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    portal.remove();
    vi.restoreAllMocks();
  });

  const flush = async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  };

  async function renderPage({
    provider,
    sessionId,
    mode,
  }: {
    provider: ManagedAgentProvider;
    sessionId?: string;
    mode: 'gateway' | 'home';
  }) {
    const content = (
      <ManagedSessionsPage
        sessionId={sessionId}
        managedAgentProvider={provider}
        hostSessionOnly={mode === 'home'}
        onSelectSession={vi.fn()}
      />
    );
    await act(async () => {
      root.render(
        <WebShellPortalRootContext.Provider value={portal}>
          <I18nProvider language="en">
            {mode === 'gateway' ? (
              <ManagedGatewayContext.Provider value={true}>
                {content}
              </ManagedGatewayContext.Provider>
            ) : (
              content
            )}
          </I18nProvider>
        </WebShellPortalRootContext.Provider>,
      );
      await flush();
    });
  }

  const openHeaderMenu = () => openManagedHeaderMenu(container, flush);

  it.each(['gateway', 'home'] as const)(
    'uses unified ChatContextHeader without outline text button clutter or top strip in %s mode',
    async (mode) => {
      const summary = makeManagedSessionSummary('s-header', {
        title: 'Header consolidation check',
        workspace: {
          workspaceId: HASH_WORKSPACE_ID,
          cwdRelative: 'packages/web-shell',
        },
        capabilities: {
          canSend: true,
          canCancel: false,
          canRename: true,
          diagnostics: true,
          terminal: true,
          tasks: true,
          artifacts: true,
          btw: true,
          recap: true,
          workspaceTurns: true,
        },
      });
      const provider = makeProvider(summary, {
        renameSession: vi.fn(),
        terminal: {
          ticket: vi.fn(),
          webSocketUrl: () => 'ws://test/terminal',
        },
        tasks: {
          list: vi.fn().mockResolvedValue({ data: [], hasMore: false }),
          get: vi.fn(),
          listEvents: vi.fn(),
        },
        toolResults: {
          canDownload: false,
          getResult: vi.fn(),
          listArtifacts: vi.fn().mockResolvedValue({
            data: [],
            hasMore: false,
            nextCursor: null,
          }),
          getArtifact: vi.fn(),
          readRange: vi.fn(),
          downloadArtifact: vi.fn(),
        },
        diagnostics: {
          getContextUsage: vi.fn().mockResolvedValue(diagnosticContext),
          getStatistics: vi.fn().mockResolvedValue(diagnosticStats),
          getResources: vi.fn().mockResolvedValue(diagnosticResources),
          listAgentTrace: vi.fn().mockResolvedValue(diagnosticTrace),
        },
        sideQueries: {
          context: vi.fn().mockResolvedValue(sideQueryContext),
          list: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
          create: vi.fn(),
          get: vi.fn(),
          stream: vi.fn().mockImplementation(async function* () {}),
          cancel: vi.fn(),
        },
        workspaceBinding: {
          agentId: 'agent-a',
          list: vi.fn().mockResolvedValue({
            data: [
              {
                workspaceId: HASH_WORKSPACE_ID,
                displayName: 'Core Repo',
                state: 'ready',
              },
            ],
            supported: true,
            canCreateWorkspace: false,
          }),
          create: vi.fn(),
        },
      });

      await renderPage({ provider, sessionId: 's-header', mode });

      const header = container.querySelector(
        '[data-testid="chat-context-header"]',
      );
      expect(header).not.toBeNull();
      expect(header?.parentElement?.className).toContain(
        pageStyles.sessionHeaderWrap,
      );
      // No standalone workspace binding card or top capabilities text bar.
      expect(
        container.querySelector('[data-managed-workspace-binding]'),
      ).toBeNull();
      expect(
        container.querySelector('[data-managed-surface-decisions-trigger]'),
      ).toBeNull();

      // High-frequency controls are compact icon buttons inside ChatContextHeader.
      expect(
        header?.querySelector('[data-testid="managed-terminal-trigger"]'),
      ).not.toBeNull();
      expect(
        header?.querySelector('[data-web-shell-environment-toggle]'),
      ).not.toBeNull();
      expect(
        header?.querySelector('button[aria-label="Session usage and time"]'),
      ).not.toBeNull();
      expect(
        header?.querySelector('button[aria-label="Toggle right panel"]'),
      ).not.toBeNull();

      // Low-frequency actions are NOT rendered as top-level text buttons.
      const headerButtonTexts = [...header!.querySelectorAll('button')].map(
        (button) => button.textContent?.trim(),
      );
      for (const removed of [
        'Rename',
        'Session diagnostics',
        'BTW',
        'Recap',
        'Managed capabilities',
      ]) {
        expect(headerButtonTexts).not.toContain(removed);
      }

      // Gateway workspace label hides the raw 64-char hash behind its display name.
      if (mode === 'gateway') {
        const wsIcon = header?.querySelector(
          '[data-testid="chat-header-workspace"]',
        );
        expect(wsIcon?.getAttribute('aria-label')).toContain('Core Repo');
        expect(wsIcon?.getAttribute('aria-label')).not.toContain(
          HASH_WORKSPACE_ID,
        );
      }

      // All low-frequency actions + Managed capabilities live in the ··· menu.
      await openHeaderMenu();
      const menuLabels = [...portal.querySelectorAll('[role="menuitem"]')].map(
        (item) => item.textContent?.trim(),
      );
      expect(menuLabels).toEqual(
        expect.arrayContaining([
          'Rename',
          'Session diagnostics',
          'BTW',
          'Recap',
          'Managed capabilities',
        ]),
      );

      // Opening Managed capabilities from the ··· menu opens the dialog cleanly.
      const capItem = portal.querySelector<HTMLElement>(
        '[data-managed-surface-decisions-trigger]',
      )!;
      await act(async () => {
        capItem.click();
        await flush();
      });
      expect(
        portal.querySelector('[data-managed-surface-decisions]'),
      ).not.toBeNull();
    },
  );

  it('keeps Managed capabilities reachable via a subtle icon button when no session is selected in gateway mode', async () => {
    const provider = makeProvider(makeManagedSessionSummary('s-1'));
    await renderPage({ provider, sessionId: undefined, mode: 'gateway' });

    const trigger = container.querySelector<HTMLButtonElement>(
      '[data-managed-surface-decisions-trigger]',
    );
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent?.trim()).toBe('');
    expect(trigger?.getAttribute('aria-label')).toBe('Managed capabilities');
    expect(trigger?.parentElement?.className).toContain(
      pageStyles.emptyStateChrome,
    );

    await act(async () => {
      trigger!.click();
      await flush();
    });
    expect(
      portal.querySelector('[data-managed-surface-decisions]'),
    ).not.toBeNull();
  });

  it('aligns the loaded-window notice inside sessionNoticeBand rather than flush left', async () => {
    const summary = makeManagedSessionSummary('s-older');
    const provider = makeProvider(summary, {
      getTranscript: vi.fn().mockResolvedValue({
        events: [],
        olderCursor: 'cursor-1',
        lastEventId: 10,
      }),
    });
    await renderPage({ provider, sessionId: 's-older', mode: 'gateway' });

    const notice = container.querySelector(
      '[data-managed-loaded-window-notice]',
    );
    expect(notice).not.toBeNull();
    expect(notice?.className).toContain(pageStyles.sessionNoticeBand);
    expect(notice?.textContent).toBe('From the loaded session transcript.');
  });
});
