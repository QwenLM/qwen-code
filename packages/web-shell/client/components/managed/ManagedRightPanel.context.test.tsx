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
import { artifact, result } from './managed-tool-result.test-fixtures';
import type { ManagedToolResultReader } from './managed-tool-result-types';
import type {
  ManagedAgentProvider,
  ManagedAgentSessionSummary,
  ManagedDiagnosticContextUsage,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { diagnosticContext } from './managed-diagnostics.test-fixtures';

function richContext(): ManagedDiagnosticContextUsage {
  return {
    ...diagnosticContext,
    sessionId: 'session-1',
    context: {
      ...diagnosticContext.context!,
      inputTokens: 60_000,
      contextWindowSize: 200_000,
      details: [{ category: 'builtinTools', name: 'read_file', tokens: 20 }],
    },
  };
}

describe('ManagedRightPanel context contribution (S5)', () => {
  let root: Root;
  let container: HTMLDivElement;
  let reader: ManagedToolResultReader;
  let diagnostics: ManagedDiagnosticsProvider;
  let onClose: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    onClose = vi.fn();
    reader = {
      canDownload: true,
      getResult: vi
        .fn()
        .mockResolvedValue({ result, access: { can_read_content: true } }),
      getArtifact: vi
        .fn()
        .mockResolvedValue({ artifact, access: { can_read_content: true } }),
      listArtifacts: vi.fn().mockResolvedValue({
        data: [],
        hasMore: false,
        nextCursor: null,
      }),
      readRange: vi.fn().mockResolvedValue(new Uint8Array()),
      downloadArtifact: vi.fn().mockResolvedValue(undefined),
    };
    diagnostics = {
      getContextUsage: vi.fn().mockResolvedValue(richContext()),
      getStatistics: vi.fn(),
      getResources: vi.fn(),
      listAgentTrace: vi.fn(),
    } as unknown as ManagedDiagnosticsProvider;
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  async function render(props: {
    reader?: ManagedToolResultReader;
    diagnostics?: ManagedDiagnosticsProvider;
    initialKind?: string;
    contextRevision?: string;
    compression?: {
      canCompress: boolean;
      compressing: boolean;
      compress: () => Promise<void>;
    };
    openRequestId?: number;
  }) {
    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <ManagedRightPanel
            reader={props.reader}
            provider={
              { diagnostics: props.diagnostics } as ManagedAgentProvider
            }
            capabilities={
              props.diagnostics
                ? ({
                    diagnostics: true,
                  } as ManagedAgentSessionSummary['capabilities'])
                : undefined
            }
            running={false}
            compression={props.compression}
            contextRevision={props.contextRevision}
            sessionId="session-1"
            clientId="client"
            initialKind={props.initialKind}
            openRequestId={props.openRequestId}
            onClose={onClose}
          />
        </I18nProvider>,
      );
      await flush();
    });
  }

  const tabTitles = () =>
    [...document.body.querySelectorAll('[role="tab"]')].map(
      (tab) => tab.textContent,
    );

  it('opens the context tab for diagnostics-only sessions', async () => {
    await render({ diagnostics, initialKind: 'context' });
    expect(tabTitles()).toEqual(['Context Usage']);
    expect(document.body.textContent).toContain('30.0%');
    expect(document.body.textContent).toContain('read_file');
    expect(diagnostics.getContextUsage).toHaveBeenCalledWith('session-1', {
      clientId: 'client',
      signal: expect.any(AbortSignal),
    });
    // The tool-results contribution stays hidden without a reader.
    expect(document.body.textContent).not.toContain('Outputs');
  });

  it('keeps tool-results-only sessions unchanged', async () => {
    await render({ reader });
    expect(tabTitles()).toEqual(['Outputs']);
    expect(document.body.textContent).not.toContain('Context Usage');
  });

  it('lists both contributions when both capabilities exist', async () => {
    await render({ reader, diagnostics, initialKind: 'context' });
    expect(tabTitles()).toEqual(['Context Usage']);
    const labels = await openRightPanelAddMenu(document.body);
    expect(labels.some((label) => label.includes('Outputs'))).toBe(true);
    expect(labels.some((label) => label.includes('Context Usage'))).toBe(true);
  });

  it('leaves the panel empty when the requested kind is unavailable', async () => {
    await render({ reader, initialKind: 'context' });
    // S4 contract: an unavailable requested kind opens nothing; the empty
    // state offers the registered contributions instead.
    expect(tabTitles()).toEqual([]);
    const actions = document.body.querySelector(
      '[data-testid="right-panel-empty-actions"]',
    );
    expect(actions?.textContent).toContain('Outputs');
    expect(document.body.textContent).not.toContain('Context Usage');
  });

  it('wires compression controls into the context tab', async () => {
    const compress = vi.fn(async () => {});
    await render({
      diagnostics,
      initialKind: 'context',
      compression: { canCompress: true, compressing: false, compress },
    });
    const button = [...document.body.querySelectorAll('button')].find(
      (node) => node.textContent === 'Compress context',
    ) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    await act(async () => button.click());
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it('re-opens a closed context tab on a repeated identical open request', async () => {
    await render({ diagnostics, initialKind: 'context', openRequestId: 1 });
    expect(tabTitles()).toEqual(['Context Usage']);
    // Close the tab, leaving the panel mounted with an empty tab strip.
    const close = [...document.body.querySelectorAll('button')].find((node) =>
      node.getAttribute('aria-label')?.startsWith('Close Context Usage'),
    ) as HTMLButtonElement;
    await act(async () => close.click());
    expect(tabTitles()).toEqual([]);
    // A second identical request (new identity) must re-create the tab.
    await render({ diagnostics, initialKind: 'context', openRequestId: 2 });
    expect(tabTitles()).toEqual(['Context Usage']);
  });

  it('defers revision-driven context reads while hidden behind another tab and catches up on return', async () => {
    await render({
      reader,
      diagnostics,
      initialKind: 'context',
      contextRevision: 'rev-1',
    });
    expect(diagnostics.getContextUsage).toHaveBeenCalledTimes(1);
    // Open Outputs so Context Usage stays mounted but hidden.
    await openRightPanelAddMenu(document.body);
    const outputsEntry = [
      ...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    ].find((node) => node.textContent?.includes('Outputs'))!;
    await act(async () => {
      outputsEntry.click();
      await flush();
    });
    expect(tabTitles()).toEqual(['Context Usage', 'Outputs']);
    // Advance revision while Context Usage is hidden: zero reads.
    await render({
      reader,
      diagnostics,
      initialKind: 'context',
      contextRevision: 'rev-2',
    });
    expect(diagnostics.getContextUsage).toHaveBeenCalledTimes(1);
    // Switching back to Context Usage catches up with one fresh read.
    const contextTab = [
      ...document.body.querySelectorAll<HTMLElement>('[role="tab"]'),
    ].find((node) => node.textContent?.includes('Context Usage'))!;
    await act(async () => {
      contextTab.click();
      await flush();
    });
    expect(diagnostics.getContextUsage).toHaveBeenCalledTimes(2);
  });

  it('renders no tabs or actions without any capability', async () => {
    await render({});
    expect(tabTitles()).toEqual([]);
    expect(document.body.textContent).not.toContain('Outputs');
    expect(document.body.textContent).not.toContain('Context Usage');
  });
});
