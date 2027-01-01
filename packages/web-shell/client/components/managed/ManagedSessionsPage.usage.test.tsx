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
import {
  emptyManagedEventStream,
  makeManagedSessionSummary,
  makeManagedSessionTranscript,
} from './managed-sessions-page.test-helpers';
import { stubMatchMedia } from './managed-right-panel.test-helpers';

function makeSummary(
  sessionId = 's0',
  capabilities: Partial<ManagedAgentSessionSummary['capabilities']> = {},
): ManagedAgentSessionSummary {
  return makeManagedSessionSummary(sessionId, {
    capabilities: { canSend: true, canCancel: false, ...capabilities },
  });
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
    getTranscript: vi
      .fn()
      .mockResolvedValue(makeManagedSessionTranscript(sessionId)),
    subscribeEvents: vi.fn().mockImplementation(emptyManagedEventStream),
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
    localStorage.clear();
    stubMatchMedia(true);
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
        node.getAttribute('role') !== 'tab' &&
        (node.textContent?.trim() === label ||
          node.getAttribute('aria-label') === label),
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

  it('keeps the usage tab reachable even when a transient session read signal is recorded', async () => {
    const getSession = vi
      .fn()
      .mockResolvedValueOnce(makeSummary('s0', DIAGNOSTICS_ONLY))
      .mockRejectedValueOnce(new Error('transient summary read failure'))
      .mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY));
    const provider = makeProvider(getSession);
    await render(provider, { hostSessionOnly: true });
    // Bootstrap plus the routine read that follows the completed stream:
    // the second read fails and books detail.signals.session while the
    // retained summary stays on screen; rightPanelAvailable must ignore the
    // transient signal (R1-8).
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

  it('opens usage from the embedded header on the first click when only diagnostics exist', async () => {
    const provider = makeProvider(
      vi.fn().mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY)),
    );
    await render(provider);
    expect(buttonByText('Outputs')).toBeUndefined();
    const opener = buttonByText('Session usage and time');
    expect(opener).toBeTruthy();
    await act(async () => {
      opener!.click();
      await flush();
    });
    // First click must land directly on the Usage & Time tab, not an empty-actions card.
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeNull();
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
  });

  it('keeps the open usage tab and hides Outputs while a page-level Refresh reloads the summary', async () => {
    let release: ((summary: ManagedAgentSessionSummary) => void) | undefined;
    let holdReload = false;
    const getSession = vi.fn().mockImplementation(() => {
      if (holdReload) {
        return new Promise<ManagedAgentSessionSummary>((resolve) => {
          release = resolve;
        });
      }
      return Promise.resolve(makeSummary('s0', DIAGNOSTICS_ONLY));
    });
    const provider = makeProvider(getSession);
    // Embedded layout (no hostSessionOnly) renders the page-level Refresh button.
    await render(provider);
    await act(async () => {
      buttonByText('Session usage and time')!.click();
      await flush();
    });
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);
    expect(buttonByText('Session usage and time')).toBeTruthy();

    // Find the page-level Refresh button by visible text (distinct from the
    // panel's own icon-only Refresh button whose textContent is empty).
    const pageRefresh = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent?.trim() === 'Refresh');
    expect(pageRefresh).toBeTruthy();
    const callsBeforeRefresh = getSession.mock.calls.length;
    holdReload = true;
    await act(async () => {
      pageRefresh!.click();
      await flush();
    });
    // Positive controls: the page reload actually started and dropped summary
    // (the summary-gated embedded header opener disappears and Loading… renders).
    expect(getSession.mock.calls.length).toBeGreaterThan(callsBeforeRefresh);
    expect(release).toBeTruthy();
    expect(buttonByText('Session usage and time')).toBeUndefined();
    expect(document.body.textContent).toContain('Loading…');
    // During the reload window, last-known capabilities must keep Usage open
    // and never fall back to provider.toolResults (Outputs).
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector('[data-testid="right-panel-empty-actions"]'),
    ).toBeNull();
    expect(provider.toolResults!.listArtifacts).not.toHaveBeenCalled();

    holdReload = false;
    await act(async () => {
      release!(makeSummary('s0', DIAGNOSTICS_ONLY));
      await flush();
    });
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);
  });

  it('does not borrow another provider capabilities when switching providers during a reload window', async () => {
    let holdReload = false;
    const providerA = makeProvider(
      vi.fn().mockImplementation(() => {
        if (holdReload)
          return new Promise<ManagedAgentSessionSummary>(() => {});
        return Promise.resolve(makeSummary('s0', DIAGNOSTICS_ONLY));
      }),
    );
    await render(providerA);
    await act(async () => {
      buttonByText('Session usage and time')!.click();
      await flush();
    });
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);

    // Enter a genuine summary===undefined reload window while the Usage tab
    // stays open, holding lastCapabilitiesRef for (providerA, 's0').
    const pageRefresh = [
      ...document.body.querySelectorAll<HTMLButtonElement>('button'),
    ].find((node) => node.textContent?.trim() === 'Refresh')!;
    holdReload = true;
    await act(async () => {
      pageRefresh.click();
      await flush();
    });
    expect(buttonByText('Session usage and time')).toBeUndefined();
    expect(document.body.textContent).toContain('Loading…');

    // Switch to a second provider over the same sessionId while its summary
    // is still pending: in the synchronous render frame before the cleanup
    // effect runs, the provider key must reject providerA's cached
    // diagnostics capability so providerB.diagnostics is never queried.
    const providerB = makeProvider(
      vi.fn().mockImplementation(() => new Promise(() => {})),
    );
    await render(providerB);
    expect(providerB.diagnostics!.getStatistics).not.toHaveBeenCalled();
  });

  it('stamps data-focus-restore during synchronous focus return on close and clears it afterward', async () => {
    const provider = makeProvider(
      vi.fn().mockResolvedValue(makeSummary('s0', DIAGNOSTICS_ONLY)),
    );
    await render(provider);
    const opener = buttonByText('Session usage and time')!;
    expect(opener).toBeTruthy();
    const observedMarkers: Array<string | undefined> = [];
    opener.addEventListener(
      'focus',
      () => {
        observedMarkers.push(opener.dataset.focusRestore);
      },
      true,
    );
    // Focus opener and click it to open the Usage tab (records opener as focus target).
    await act(async () => {
      opener.focus();
      opener.click();
      await flush();
    });
    expect(tabs()).toEqual([expect.stringContaining('Usage & Time')]);
    observedMarkers.length = 0;

    // Close the panel via the right-panel toggle button; restoreOutputFocus
    // must stamp dataset.focusRestore === '1' for the synchronous focus event
    // and remove it in finally.
    const closeBtn = document.body.querySelector<HTMLButtonElement>(
      'aside[aria-label="Right panel"] button[aria-label="Toggle right panel"]',
    )!;
    expect(closeBtn).toBeTruthy();
    // Move focus into the panel (as happens in a real browser when clicking
    // closeBtn) so closing fires a real focus transition back onto opener.
    await act(async () => {
      closeBtn.focus();
      closeBtn.click();
      await flush();
    });
    expect(document.activeElement).toBe(opener);
    expect(observedMarkers).toEqual(['1']);
    expect(opener.dataset.focusRestore).toBeUndefined();
  });
});
