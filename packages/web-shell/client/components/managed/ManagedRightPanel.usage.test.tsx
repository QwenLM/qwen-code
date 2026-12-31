// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ManagedRightPanel } from './ManagedRightPanel';
import {
  flushManagedPanel as flush,
  openRightPanelAddMenu,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import type { ManagedToolResultReader } from './managed-tool-result-types';

const SESSION = 'session-usage';

function diagnosticsProvider(): ManagedDiagnosticsProvider {
  return {
    getStatistics: vi
      .fn()
      .mockResolvedValue({ ...diagnosticStats, sessionId: SESSION }),
  } as unknown as ManagedDiagnosticsProvider;
}

function buttons(scope: ParentNode): HTMLButtonElement[] {
  return [...scope.querySelectorAll('button')];
}

describe('ManagedRightPanel usage contribution', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function caps(
    overrides: Partial<ManagedAgentSessionSummary['capabilities']> = {},
  ): ManagedAgentSessionSummary['capabilities'] {
    return { canSend: true, canCancel: false, ...overrides };
  }

  async function render(
    provider: ManagedAgentProvider,
    capabilities = caps({ diagnostics: true }),
    initialKind?: string,
    currentModel?: string,
  ) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            reader={provider.toolResults}
            provider={provider}
            capabilities={capabilities}
            running={false}
            sessionId={SESSION}
            clientId="client-a"
            currentModel={currentModel}
            initialKind={initialKind}
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await act(async () => {});
    await flush();
  }

  function emptyActions(): HTMLElement | null {
    return document.body.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
  }

  async function openAddMenu(): Promise<string[]> {
    return openRightPanelAddMenu(document.body);
  }

  it('offers usage without tool results and opens it from the empty state', async () => {
    const diagnostics = diagnosticsProvider();
    await render({ diagnostics } as ManagedAgentProvider);
    // S4 contract: no auto-open fallback; the empty state offers the single
    // registered contribution and the user opens it explicitly.
    const actions = emptyActions();
    expect(actions).toBeTruthy();
    // S5 registers context beside usage on diagnostics-only sessions.
    expect(buttons(actions!).length).toBe(2);
    expect(actions!.textContent).not.toContain('Outputs');
    const usageButton = buttons(actions!).find((node) =>
      node.textContent?.includes('Usage & Time'),
    );
    expect(usageButton).toBeTruthy();
    await act(async () => {
      usageButton!.click();
      await flush();
    });
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(1);
    expect(tabs[0]!.textContent).toContain('Usage & Time');
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeTruthy();
    expect(
      document.body.querySelector(
        '[data-testid="token-usage-tool-time-unavailable"]',
      ),
    ).toBeTruthy();
    expect(diagnostics.getStatistics).toHaveBeenCalledWith(
      SESSION,
      expect.objectContaining({ clientId: 'client-a' }),
    );
  });

  it('lists both contributions when both capabilities exist', async () => {
    const reader = {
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
    } as unknown as ManagedToolResultReader;
    await render(
      {
        toolResults: reader,
        diagnostics: diagnosticsProvider(),
      } as ManagedAgentProvider,
      caps({ artifacts: true, diagnostics: true }),
    );
    // The initial tool-results tab is open; the add menu lists both kinds.
    const tabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(tabs.length).toBe(1);
    expect(tabs[0]!.textContent).toContain('Outputs');
    const items = await openAddMenu();
    expect(items).toEqual([
      expect.stringContaining('Outputs'),
      expect.stringContaining('Usage & Time'),
      expect.stringContaining('Context Usage'),
    ]);
  });

  it('renders no usage entry without the diagnostics capability', async () => {
    const reader = {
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
    } as unknown as ManagedToolResultReader;
    await render(
      { toolResults: reader } as ManagedAgentProvider,
      caps({ artifacts: true }),
    );
    const items = await openAddMenu();
    expect(items).toEqual([expect.stringContaining('Outputs')]);
  });

  it('shows an empty panel without actions when no capability exists', async () => {
    await render({} as ManagedAgentProvider, caps());
    const actions = emptyActions();
    expect(actions).toBeTruthy();
    expect(buttons(actions!).length).toBe(0);
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(0);
  });

  it('drops an open usage tab when the diagnostics capability disappears', async () => {
    const provider = {
      diagnostics: diagnosticsProvider(),
    } as ManagedAgentProvider;
    await render(provider);
    // Open usage from the empty state (S4 contract: no auto-open fallback).
    const actions = emptyActions();
    expect(actions).toBeTruthy();
    const usageButton = buttons(actions!).find((node) =>
      node.textContent?.includes('Usage & Time'),
    );
    expect(usageButton).toBeTruthy();
    await act(async () => {
      usageButton!.click();
      await flush();
    });
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(1);
    // Only the capability flag changes; the provider keeps diagnostics so
    // the gate's capability clause is the sole load-bearing input.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            provider={provider}
            capabilities={caps()}
            running={false}
            sessionId={SESSION}
            clientId="client-a"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    expect(document.body.querySelectorAll('[role="tab"]').length).toBe(0);
    expect(
      document.body.querySelector('[data-testid="token-usage-hero"]'),
    ).toBeNull();
    expect(buttons(emptyActions()!).length).toBe(0);
  });

  it('falls back to a surviving visible tab when the active tab loses its capability', async () => {
    const reader = {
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
    } as unknown as ManagedToolResultReader;
    const provider = {
      toolResults: reader,
      diagnostics: diagnosticsProvider(),
    } as ManagedAgentProvider;
    // Open Usage first so it is tabs[0], then open Outputs as tabs[1] and
    // switch back to Usage so Usage is both tabs[0] and the active tab;
    // dropping diagnostics must activate Outputs (visibleTabs[0]) rather than
    // resolving to the hidden tabs[0] and rendering a blank body.
    await render(
      provider,
      caps({ artifacts: true, diagnostics: true }),
      'usage',
    );
    const items = await openAddMenu();
    expect(items.some((label) => label.includes('Outputs'))).toBe(true);
    const outputsItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((node) => node.textContent?.includes('Outputs'));
    await act(async () => {
      outputsItem!.click();
      await flush();
    });
    const tabsBefore = [
      ...document.body.querySelectorAll<HTMLElement>('[role="tab"]'),
    ];
    expect(tabsBefore.length).toBe(2);
    expect(tabsBefore[0]!.textContent).toContain('Usage & Time');
    expect(tabsBefore[1]!.textContent).toContain('Outputs');
    // Re-select Usage so activeTabId points at tabs[0], the tab about to disappear.
    await act(async () => {
      tabsBefore[0]!.click();
      await flush();
    });
    expect(tabsBefore[0]!.getAttribute('aria-selected')).toBe('true');

    // Drop only diagnostics; artifacts stays enabled.
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            reader={reader}
            provider={provider}
            capabilities={caps({ artifacts: true, diagnostics: false })}
            running={false}
            sessionId={SESSION}
            clientId="client-a"
            initialKind="usage"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
    });
    await flush();
    const survivingTabs = [...document.body.querySelectorAll('[role="tab"]')];
    expect(survivingTabs.length).toBe(1);
    expect(survivingTabs[0]!.textContent).toContain('Outputs');
    expect(survivingTabs[0]!.getAttribute('aria-selected')).toBe('true');
    // The surviving Outputs tab body must actually be visible (not hidden).
    const tabpanel = document.body.querySelector('[role="tabpanel"]');
    expect(tabpanel).toBeTruthy();
    const visibleBodies = [...tabpanel!.children].filter(
      (child) => !(child as HTMLElement).hidden,
    );
    expect(visibleBodies.length).toBe(1);
  });

  it('pauses the 5 s usage polling while hidden behind another tab and refreshes on return', async () => {
    vi.useFakeTimers();
    const diagnostics = diagnosticsProvider();
    const reader = {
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
    } as unknown as ManagedToolResultReader;
    const provider = {
      toolResults: reader,
      diagnostics,
    } as ManagedAgentProvider;
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            reader={reader}
            provider={provider}
            capabilities={caps({ artifacts: true, diagnostics: true })}
            running={false}
            sessionId={SESSION}
            clientId="client-a"
            initialKind="usage"
            onClose={vi.fn()}
          />
        </I18nProvider>,
      );
      await flush();
    });
    expect(diagnostics.getStatistics).toHaveBeenCalledTimes(1);

    // Open Outputs so Usage & Time stays mounted but hidden.
    await openAddMenu();
    const outputsItem = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((node) => node.textContent?.includes('Outputs'))!;
    await act(async () => {
      outputsItem.click();
      await flush();
    });
    const countWhileHiddenStart = (
      diagnostics.getStatistics as ReturnType<typeof vi.fn>
    ).mock.calls.length;

    // Advance three 5 s intervals: hidden Usage tab must not poll.
    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await flush();
    });
    expect(diagnostics.getStatistics).toHaveBeenCalledTimes(
      countWhileHiddenStart,
    );

    // Switching back to Usage & Time resumes with a fresh read.
    const usageTab = [
      ...document.body.querySelectorAll<HTMLElement>('[role="tab"]'),
    ].find((node) => node.textContent?.includes('Usage & Time'))!;
    await act(async () => {
      usageTab.click();
      await flush();
    });
    expect(
      (diagnostics.getStatistics as ReturnType<typeof vi.fn>).mock.calls.length,
    ).toBeGreaterThan(countWhileHiddenStart);
  });

  it('forwards currentModel into the Managed usage hero speed and first token', async () => {
    const base = diagnosticStats.statistics!;
    const keyA = 'a'.repeat(64);
    const keyB = 'b'.repeat(64);
    const diagnostics = {
      getStatistics: vi.fn().mockResolvedValue({
        ...diagnosticStats,
        sessionId: SESSION,
        statistics: {
          ...base,
          models: [
            {
              key: keyA,
              name: 'model-a',
              nameTruncated: false,
              metrics: base.totals,
            },
            {
              key: keyB,
              name: 'model-b',
              nameTruncated: false,
              metrics: base.totals,
            },
          ],
          recent: [
            {
              executionId: 'e-a',
              source: 'main',
              modelKey: keyA,
              at: 5_000,
              outcome: 'success',
              durationMs: 1_100,
              ttftMs: 900,
              generationMs: 1_000,
              outputTokens: 50,
              failureKind: null,
              statusCode: null,
              backoffRetryOrdinal: 0,
            },
            {
              executionId: 'e-b',
              source: 'main',
              modelKey: keyB,
              at: 2_000,
              outcome: 'success',
              durationMs: 600,
              ttftMs: 300,
              generationMs: 500,
              outputTokens: 150,
              failureKind: null,
              statusCode: null,
              backoffRetryOrdinal: 0,
            },
          ],
        },
      }),
    } as unknown as ManagedDiagnosticsProvider;
    await render(
      { diagnostics } as ManagedAgentProvider,
      caps({ diagnostics: true }),
      'usage',
      'model-b',
    );
    const hero = document.body.querySelector(
      '[data-testid="token-usage-hero"]',
    )!;
    const speedCard = [...hero.children].find((node) =>
      node.textContent?.startsWith('Output speed'),
    ) as HTMLElement;
    expect(speedCard.textContent).toBe('Output speed188 tok/s');
    expect(speedCard.getAttribute('title')).toContain(
      'model-b · Recent 1 main request (incl. TTFT): 188 tok/s',
    );
    const firstTokenCard = [...hero.children].find((node) =>
      node.textContent?.startsWith('First token'),
    ) as HTMLElement;
    expect(firstTokenCard.textContent).toBe('First token300ms');
  });
});
