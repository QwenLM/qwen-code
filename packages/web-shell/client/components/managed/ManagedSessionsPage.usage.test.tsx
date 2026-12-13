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
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedAgentSessionTranscript,
} from './managed-agent-provider';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';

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

import { ManagedSessionsPage } from './ManagedSessionsPage';

function makeSummary(
  sessionId = 's0',
  capabilities: Partial<ManagedAgentSessionSummary['capabilities']> = {},
): ManagedAgentSessionSummary {
  return {
    sessionId,
    activeTurnId: 'p1',
    title: `Task ${sessionId}`,
    createdAt: 10,
    updatedAt: 20,
    admittedAt: 10,
    phase: 'completed',
    runtimeReady: true,
    runtimeState: 'ready',
    capabilities: { canSend: true, canCancel: false, ...capabilities },
  };
}

function makeTranscript(sessionId = 's0'): ManagedAgentSessionTranscript {
  return {
    sessionId,
    events: [],
    hasOlder: false,
    nextBeforeEventId: undefined,
    lastEventId: 0,
  };
}

const DIAGNOSTICS_ONLY = { diagnostics: true, artifacts: false };

function makeProvider(
  getSession: ManagedAgentProvider['getSession'],
  sessionId = 's0',
): ManagedAgentProvider {
  return {
    storageKey: 'test-managed-usage',
    listSessions: vi.fn().mockResolvedValue({
      sessions: [makeSummary(sessionId, DIAGNOSTICS_ONLY)],
      nextCursor: undefined,
      hasMore: false,
    }),
    getSession,
    getTranscript: vi.fn().mockResolvedValue(makeTranscript(sessionId)),
    subscribeEvents: vi.fn().mockImplementation(async function* () {}),
    createSession: vi.fn(),
    submitPrompt: vi.fn(),
    cancel: vi.fn(),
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
      getStatistics: vi
        .fn()
        .mockResolvedValue({ ...diagnosticStats, sessionId }),
      getContextUsage: vi.fn(),
      getResources: vi.fn(),
      listAgentTrace: vi.fn(),
    },
  } as unknown as ManagedAgentProvider;
}

describe('ManagedSessionsPage usage & time wiring', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('1001'),
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const flush = async () => {
    for (let i = 0; i < 80; i++) await Promise.resolve();
  };

  async function render(
    provider: ManagedAgentProvider,
    extraProps: { hostSessionOnly?: boolean; sessionId?: string } = {},
  ) {
    const { sessionId = 's0', ...rest } = extraProps;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedSessionsPage
            sessionId={sessionId}
            onSelectSession={vi.fn()}
            managedAgentProvider={provider}
            {...rest}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  function buttonByText(label: string) {
    return [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find(
      (node) =>
        node.textContent?.trim() === label ||
        node.getAttribute('aria-label') === label,
    );
  }

  function tabs(): string[] {
    return [...document.body.querySelectorAll('[role="tab"]')].map(
      (node) => node.textContent ?? '',
    );
  }

  async function openUsageFromEmptyActions() {
    const actions = document.body.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    expect(actions).toBeTruthy();
    const labels = [...actions!.querySelectorAll('button')].map(
      (node) => node.textContent,
    );
    expect(labels.some((text) => text?.includes('Usage & Time'))).toBe(true);
    expect(labels.some((text) => text?.includes('Outputs'))).toBe(false);
    await act(async () => {
      [...actions!.querySelectorAll('button')]
        .find((node) => node.textContent?.includes('Usage & Time'))!
        .click();
      await flush();
    });
  }

  it('offers usage and context without Outputs for diagnostics-only sessions even when the provider has toolResults', async () => {
    const provider = makeProvider(
      vi.fn().mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY)),
    );
    await render(provider, { hostSessionOnly: true });
    const toggle = buttonByText('Toggle right panel');
    expect(toggle).toBeTruthy();
    await act(async () => {
      toggle!.click();
      await flush();
    });
    await openUsageFromEmptyActions();
    expect(tabs().length).toBe(1);
    expect(tabs()[0]).toContain('Usage & Time');
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
    // With a tab open the empty-action list must NOT render beside it.
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeNull();
  });

  it('keeps the usage tab mounted through a failed summary read', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(makeSummary('s0', DIAGNOSTICS_ONLY))
      .mockRejectedValueOnce(new Error('transient summary read failure'))
      .mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY));
    const provider = makeProvider(getSession);
    await render(provider, { hostSessionOnly: true });
    // Bootstrap plus the routine read that follows the completed stream:
    // the second read fails and books the transient session signal while
    // the last good summary stays on screen.
    expect(getSession).toHaveBeenCalledTimes(2);
    const toggle = buttonByText('Toggle right panel');
    expect(toggle).toBeTruthy();
    await act(async () => {
      toggle!.click();
      await flush();
    });
    await openUsageFromEmptyActions();
    expect(tabs()[0]).toContain('Usage & Time');
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
  });

  it('opens usage from the embedded header when only diagnostics exist', async () => {
    const provider = makeProvider(
      vi.fn().mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY)),
    );
    await render(provider);
    expect(buttonByText('Outputs')).toBeUndefined();
    const opener = buttonByText('Usage & Time');
    expect(opener).toBeTruthy();
    await act(async () => {
      opener!.click();
      await flush();
    });
    await openUsageFromEmptyActions();
    expect(tabs()[0]).toContain('Usage & Time');
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
  });

  it('keeps the open usage tab and hides Outputs while the summary reloads', async () => {
    let release: ((summary: ManagedAgentSessionSummary) => void) | undefined;
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(makeSummary('s0', DIAGNOSTICS_ONLY))
      .mockImplementation(
        () =>
          new Promise<ManagedAgentSessionSummary>((resolve) => {
            release = resolve;
          }),
      );
    const provider = makeProvider(getSession);
    await render(provider, { hostSessionOnly: true });
    const toggle = buttonByText('Toggle right panel');
    await act(async () => {
      toggle!.click();
      await flush();
    });
    await openUsageFromEmptyActions();
    expect(tabs()[0]).toContain('Usage & Time');

    // Refresh bumps the revision: the summary drops out while the read is
    // in flight, but the panel must keep the last known capabilities.
    await act(async () => {
      buttonByText('Refresh')!.click();
      await flush();
    });
    expect(release).toBeTruthy();
    expect(tabs()[0]).toContain('Usage & Time');
    expect(buttonByText('Outputs')).toBeUndefined();
    const actions = document.body.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    expect(actions).toBeNull();

    await act(async () => {
      release!(makeSummary('s0', DIAGNOSTICS_ONLY));
      await flush();
    });
    expect(tabs()[0]).toContain('Usage & Time');
  });

  it('never offers the previous session capabilities while the next summary loads', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(
        makeSummary('s0', { artifacts: true, diagnostics: true }),
      )
      .mockImplementation(
        () =>
          new Promise<ManagedAgentSessionSummary>(() => {
            // Session B's summary stays in flight for the whole window.
          }),
      );
    const provider = makeProvider(getSession);
    await render(provider, { hostSessionOnly: true });
    expect(buttonByText('Toggle right panel')).toBeTruthy();

    // Switch to a session whose summary has not arrived: the header toggle
    // must not flash availability from the previous session's capabilities.
    await render(provider, { sessionId: 's1', hostSessionOnly: true });
    expect(buttonByText('Toggle right panel')).toBeUndefined();
  });
});
