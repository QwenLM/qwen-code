// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionActions,
  DaemonSessionContextCompositionStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextComposition } from './ContextComposition';
import type { ContextCompositionSource } from './context-composition-view';

function compositionFixture(
  sessionId = 's-1',
): DaemonSessionContextCompositionStatus {
  return {
    v: 1,
    sessionId,
    collectedAt: '2026-12-15T10:00:00.000Z',
    composition: {
      modelName: 'qwen-test',
      contextWindowSize: 200_000,
      contextWindowKnown: true,
      lastReportedContextTokens: 18_400,
      activeHistoryAvailable: true,
      overallAccuracy: 'actual',
      isCompressed: true,
      redactionStats: {
        internalLayersWithheld: 3,
        hiddenThoughtsOmitted: 2,
        secretsRedactedCount: 1,
      },
      systemPrompt: {
        estimatedTokens: 3_100,
        accuracy: 'estimated',
        layers: [
          {
            id: 'base',
            sourceKind: 'builtin_system',
            cacheTier: 'stable',
            estimatedTokens: 2_600,
            accuracy: 'estimated',
            visibility: 'metadata_only',
          },
          {
            id: 'instruction_files',
            sourceKind: 'instruction_files',
            cacheTier: 'context',
            estimatedTokens: 500,
            accuracy: 'estimated',
            visibility: 'metadata_only',
            meta: { fileCount: 1, filePaths: ['AGENTS.md'] },
          },
        ],
      },
      startupContext: {
        estimatedTokens: 700,
        accuracy: 'estimated',
        skipped: false,
        items: [
          {
            id: 'startup-0',
            sourceKind: 'environment',
            label: 'Environment context',
            estimatedTokens: 450,
            accuracy: 'estimated',
            visibility: 'user_visible',
            content: 'Working directory: /workspace/demo',
          },
          {
            id: 'startup-1',
            sourceKind: 'deferred_tools',
            label: 'Deferred tools index',
            estimatedTokens: 250,
            accuracy: 'estimated',
            visibility: 'metadata_only',
            meta: { toolCount: 5 },
          },
        ],
      },
      compression: {
        isCompressed: true,
        accuracy: 'compressed',
        summaryEstimatedTokens: 900,
        attachmentsEstimatedTokens: 150,
        restoredAttachmentCount: 1,
        hasRetainedTail: true,
        compressionCount: 1,
        lastCompression: {
          originalTokenCount: 120_000,
          newTokenCount: 14_000,
          accuracy: 'estimated',
        },
        visibility: 'user_visible',
        summaryContent: 'Prior work finalized schema migration.',
      },
      turns: {
        estimatedTokens: 1_500,
        accuracy: 'estimated',
        totalTurns: 2,
        truncated: false,
        omittedEarlierTurns: 0,
        items: [
          {
            turnNumber: 1,
            estimatedTokens: 900,
            breakdown: {
              userTokens: 120,
              assistantTokens: 380,
              toolCallTokens: 150,
              toolResultTokens: 250,
              mediaTokens: 0,
            },
            accuracy: 'compressed',
            hiddenThoughtPartCount: 2,
            toolCallCount: 1,
            toolNames: ['read_file'],
            mediaCount: 0,
            hasCompactedContent: true,
            visibility: 'user_visible',
            userPreview: 'Inspect migration script',
            assistantPreview: 'Checked migration with [REDACTED] token.',
          },
          {
            turnNumber: 2,
            estimatedTokens: 600,
            breakdown: {
              userTokens: 100,
              assistantTokens: 500,
              toolCallTokens: 0,
              toolResultTokens: 0,
              mediaTokens: 0,
            },
            accuracy: 'estimated',
            hiddenThoughtPartCount: 0,
            toolCallCount: 0,
            toolNames: [],
            mediaCount: 0,
            hasCompactedContent: false,
            visibility: 'user_visible',
            userPreview: 'Run verification tests',
            assistantPreview: 'All verification tests passed.',
          },
        ],
      },
    },
  };
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function mount(node: React.ReactNode) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<I18nProvider defaultLanguage="en">{node}</I18nProvider>);
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

describe('ContextComposition', () => {
  it('stays collapsed by default with zero fetches, then fetches once on expand with no polling', async () => {
    const getContextComposition = vi.fn(async () => compositionFixture('s-1'));
    const sessionActions = {
      getContextComposition,
    } as unknown as DaemonSessionActions;

    const el = mount(
      <ContextComposition sessionId="s-1" sessionActions={sessionActions} />,
    );

    const toggle = el.querySelector<HTMLButtonElement>(
      'button[aria-expanded]',
    )!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(getContextComposition).not.toHaveBeenCalled();

    await act(async () => {
      toggle.click();
    });

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(getContextComposition).toHaveBeenCalledTimes(1);
    expect(getContextComposition).toHaveBeenCalledWith({ silent: true });

    // Provenance badges, honesty disclaimer, redaction notice, prompt layers, compression summary, and turns render.
    expect(el.textContent).toContain('Active context window only');
    expect(el.textContent).toContain('18.4k reported');
    expect(el.textContent).toContain('3 internal layer(s) withheld');
    expect(el.textContent).toContain('AGENTS.md');
    expect(el.textContent).toContain('Prior work finalized schema migration.');
    expect(el.textContent).toContain('Turn #1');
    expect(el.textContent).toContain('Microcompacted');
    expect(el.textContent).toContain('2 hidden thought(s) omitted');
  });

  it('filters visible sections and highlights matches safely via <mark> without exposing excluded content', async () => {
    const getContextComposition = vi.fn(async () => compositionFixture('s-1'));
    const sessionActions = {
      getContextComposition,
    } as unknown as DaemonSessionActions;

    const el = mount(
      <ContextComposition sessionId="s-1" sessionActions={sessionActions} />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    });

    const input = el.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input).not.toBeNull();

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )?.set;
      setter?.call(input, 'migration');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(el.textContent).toContain('2 matching item(s)');
    expect(el.textContent).toContain('Prior work finalized schema migration.');
    expect(el.textContent).toContain('Inspect migration script');
    expect(el.textContent).not.toContain('Run verification tests');
    expect(el.querySelectorAll('mark').length).toBeGreaterThanOrEqual(2);

    // Clear search restores all turns.
    const clearBtn = el.querySelector<HTMLButtonElement>(
      'button[aria-label="Clear search"]',
    )!;
    await act(async () => {
      clearBtn.click();
    });
    expect(el.textContent).toContain('Run verification tests');
  });

  it('re-fetches on refreshRevision only when expanded, and clears stale state across session switches', async () => {
    const getContextComposition = vi
      .fn()
      .mockResolvedValueOnce(compositionFixture('s-1'))
      .mockResolvedValueOnce(compositionFixture('s-1'))
      .mockResolvedValueOnce(compositionFixture('s-2'));
    const sessionActions = {
      getContextComposition,
    } as unknown as DaemonSessionActions;

    const el = mount(
      <ContextComposition
        sessionId="s-1"
        sessionActions={sessionActions}
        refreshRevision={0}
      />,
    );

    // Bumping refreshRevision while collapsed must NOT fetch.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition
            sessionId="s-1"
            sessionActions={sessionActions}
            refreshRevision={1}
          />
        </I18nProvider>,
      );
    });
    expect(getContextComposition).not.toHaveBeenCalled();

    // Expand triggers initial fetch.
    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    });
    expect(getContextComposition).toHaveBeenCalledTimes(1);

    // Bumping refreshRevision while expanded triggers a fresh read.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition
            sessionId="s-1"
            sessionActions={sessionActions}
            refreshRevision={2}
          />
        </I18nProvider>,
      );
    });
    expect(getContextComposition).toHaveBeenCalledTimes(2);

    // Switching sessionId fetches for the new session.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition
            sessionId="s-2"
            sessionActions={sessionActions}
            refreshRevision={2}
          />
        </I18nProvider>,
      );
    });
    expect(getContextComposition).toHaveBeenCalledTimes(3);
  });

  it('supports neutral compositionSource and reports unavailable or retryable error cleanly', async () => {
    const source: ContextCompositionSource = {
      read: vi
        .fn()
        .mockRejectedValueOnce(new Error('network down'))
        .mockResolvedValueOnce(compositionFixture('s-managed')),
    };

    const el = mount(
      <ContextComposition sessionId="s-managed" source={source} />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    });

    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load context composition.',
    );

    const retry = el.querySelector<HTMLButtonElement>('[role="alert"] button')!;
    await act(async () => {
      retry.click();
    });

    expect(source.read).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Prior work finalized schema migration.');

    // Without any reader, shows explicit unavailable notice.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition sessionId="s-none" />
        </I18nProvider>,
      );
    });
    expect(el.textContent).toContain(
      'Context composition inspection is unavailable for this session.',
    );
  });

  it('rejects cross-session payloads from neutral source and surfaces inline alert on refresh failure', async () => {
    const source: ContextCompositionSource = {
      read: vi
        .fn()
        .mockResolvedValueOnce(compositionFixture('s-wrong'))
        .mockResolvedValueOnce(compositionFixture('s-right'))
        .mockRejectedValueOnce(new Error('refresh failed')),
    };

    const el = mount(
      <ContextComposition
        sessionId="s-right"
        source={source}
        refreshRevision={0}
      />,
    );

    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click();
    });
    // Mismatched sessionId must never render s-wrong's content.
    expect(el.textContent).not.toContain(
      'Prior work finalized schema migration.',
    );
    expect(el.textContent).toContain('unavailable');

    // Refresh loads the matching session cleanly.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition
            sessionId="s-right"
            source={source}
            refreshRevision={1}
          />
        </I18nProvider>,
      );
    });
    expect(el.textContent).toContain('Prior work finalized schema migration.');

    // Subsequent refresh failure must surface an inline alert even while previous data is shown.
    await act(async () => {
      root!.render(
        <I18nProvider defaultLanguage="en">
          <ContextComposition
            sessionId="s-right"
            source={source}
            refreshRevision={2}
          />
        </I18nProvider>,
      );
    });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not load context composition.',
    );
  });
});
