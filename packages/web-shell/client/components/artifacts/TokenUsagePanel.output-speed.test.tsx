// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonSessionStatsStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type Language } from '../../i18n';
import { ComposerUsageStats } from '../ComposerUsageStats';
import { ManagedUsageTab } from '../managed/ManagedUsageTab';
import { diagnosticStats } from '../managed/managed-diagnostics.test-fixtures';
import { TokenUsagePanel } from './TokenUsagePanel';
import { section } from './token-usage-panel.test-helpers';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  window.localStorage.clear();
});

function multiModelStats(): DaemonSessionStatsStatus {
  const base = Date.UTC(2026, 11, 14, 10, 0);
  return {
    v: 1,
    sessionId: 's-align',
    workspaceCwd: '/ws',
    sessionStartTimeMs: base,
    durationMs: 600_000,
    promptCount: 5,
    models: {
      'qwen4-max': {
        api: { totalRequests: 100, totalErrors: 0, totalLatencyMs: 500_000 },
        tokens: {
          prompt: 2_000_000,
          candidates: 50_000,
          total: 2_050_000,
          cached: 1_800_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 100,
          totalTtftMs: 500_000,
          totalGenerationDurationMs: 500_000,
          totalThroughputOutputTokens: 50_000,
          totalTimedGenerationDurationMs: 500_000,
          totalOutputSpeedTokens: 50_000,
          totalOutputSpeedDurationMs: 1_000_000, // 50 tok/s
        },
        timingSamples: [
          {
            at: base + 1_000,
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
          },
          {
            // Strictly newer than the active model's main samples, so losing
            // currentModel scoping would fall back to this 50 tok/s bucket.
            at: base + 10_000,
            ttftMs: 1_000,
            generationMs: 1_000,
            outputTokens: 100,
          },
        ],
      },
      'deepseek-flash': {
        api: { totalRequests: 4, totalErrors: 0, totalLatencyMs: 10_000 },
        tokens: {
          prompt: 100_000,
          candidates: 1_000,
          total: 101_000,
          cached: 50_000,
          thoughts: 0,
        },
        generation: {
          timedRequests: 4,
          totalTtftMs: 4_000,
          totalGenerationDurationMs: 2_000,
          totalThroughputOutputTokens: 1_000,
          totalTimedGenerationDurationMs: 2_000,
          totalOutputSpeedTokens: 1_000,
          totalOutputSpeedDurationMs: 6_000,
        },
        timingSamples: [
          {
            at: base + 5_000,
            ttftMs: 500,
            generationMs: 500,
            outputTokens: 200,
          },
          {
            at: base + 6_000,
            ttftMs: 500,
            generationMs: 500,
            outputTokens: 200,
          },
          {
            at: base + 7_000,
            ttftMs: 10_000,
            generationMs: 2_000,
            outputTokens: 60,
            source: 'explorer',
          },
        ],
      },
    },
    tools: {
      totalCalls: 0,
      totalSuccess: 0,
      totalFail: 0,
      totalDurationMs: 0,
      byName: {},
    },
    files: { totalLinesAdded: 0, totalLinesRemoved: 0 },
  };
}

async function renderPanel(
  currentModel: string | undefined,
  language: Language = 'en',
  stats: DaemonSessionStatsStatus = multiModelStats(),
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const getStats = vi.fn().mockResolvedValue(stats);
  const renderTree = (model: string | undefined) =>
    act(() => {
      root.render(
        <I18nProvider language={language}>
          <TokenUsagePanel
            sessionActions={{ getStats }}
            sessionId="s-align"
            currentModel={model}
          />
        </I18nProvider>,
      );
    });
  renderTree(currentModel);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return { container, rerender: renderTree };
}

describe('TokenUsagePanel active-model output speed alignment', () => {
  it('aligns the hero output speed with the active model recent main samples and exposes a localized tooltip', async () => {
    const { container, rerender } = await renderPanel(
      'deepseek-flash(anthropic)',
      'zh-CN',
    );
    const hero = section(container, 'hero');
    const speedCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('输出速度'),
    ) as HTMLElement | undefined;
    expect(speedCard).toBeDefined();
    expect(speedCard!.textContent).toBe('输出速度200 tok/s');
    expect(speedCard!.getAttribute('title')).toContain(
      'deepseek-flash · 最近 2 次主对话有效速度（含首 token）：200 tok/s',
    );
    expect(speedCard!.getAttribute('title')).toContain('纯生成 400 tok/s');
    expect(speedCard!.getAttribute('title')).toContain('会话均值');
    expect(speedCard!.getAttribute('aria-label')).toContain(
      'deepseek-flash · 最近 2 次主对话有效速度',
    );
    expect(speedCard!.tabIndex).toBe(0);
    const firstTokenCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('首 token'),
    ) as HTMLElement | undefined;
    expect(firstTokenCard!.textContent).toBe('首 token500ms');

    await act(async () => {
      rerender('qwen4-max');
    });
    const updatedHero = section(container, 'hero');
    const updatedCard = Array.from(updatedHero.children).find((node) =>
      node.textContent?.startsWith('输出速度'),
    ) as HTMLElement | undefined;
    expect(updatedCard!.textContent).toBe('输出速度50 tok/s');
    expect(updatedCard!.getAttribute('title')).toContain(
      'qwen4-max · 最近 2 次主对话有效速度（含首 token）：50 tok/s',
    );
    const updatedFirstToken = Array.from(updatedHero.children).find((node) =>
      node.textContent?.startsWith('首 token'),
    ) as HTMLElement | undefined;
    expect(updatedFirstToken!.textContent).toBe('首 token1.0s');
  });

  it('discloses the model on a cumulative reading when active model has only subagent samples', async () => {
    const base = multiModelStats();
    const stats: DaemonSessionStatsStatus = {
      ...base,
      models: {
        'slow-model': {
          api: { totalRequests: 10, totalErrors: 0, totalLatencyMs: 7_000 },
          tokens: {
            prompt: 1_000,
            candidates: 1_000,
            total: 2_000,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 10,
            totalTtftMs: 5_000,
            totalGenerationDurationMs: 5_000,
            totalThroughputOutputTokens: 1_000,
            totalTimedGenerationDurationMs: 5_000,
            totalOutputSpeedTokens: 1_000,
            totalOutputSpeedDurationMs: 7_000,
          },
          timingSamples: [
            {
              at: 1_000,
              ttftMs: 100,
              generationMs: 100,
              outputTokens: 10,
              source: 'explorer',
            },
          ],
        },
        'fast-model': {
          ...base.models['qwen4-max']!,
          timingSamples: [
            { at: 5_000, ttftMs: 500, generationMs: 500, outputTokens: 300 },
          ],
        },
      },
    };
    const { container } = await renderPanel('slow-model', 'en', stats);
    const hero = section(container, 'hero');
    const speedCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('Output speed'),
    ) as HTMLElement | undefined;
    expect(speedCard?.textContent).toBe('Output speed143 tok/s');
    expect(speedCard?.getAttribute('title')).toContain(
      'slow-model · Model cumulative (incl. TTFT): 143 tok/s',
    );
    expect(speedCard?.getAttribute('aria-label')).toContain('slow-model');
    expect(speedCard?.tabIndex).toBe(0);

    const composerContainer = document.createElement('div');
    document.body.appendChild(composerContainer);
    const composerRoot = createRoot(composerContainer);
    mounted.push({ root: composerRoot, container: composerContainer });
    act(() => {
      composerRoot.render(
        <I18nProvider language="en">
          <ComposerUsageStats
            sessionId="s-align"
            loadStats={vi.fn().mockResolvedValue(stats)}
            running={false}
            currentModel="slow-model"
            currentModelSessionId="s-align"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const composerButton = composerContainer.querySelector(
      '[data-web-shell-composer-usage] button',
    );
    expect(composerButton?.textContent).toContain('143 tok/s');
    expect(composerButton?.getAttribute('title')).toContain(
      'slow-model · Model cumulative (incl. TTFT): 143 tok/s',
    );
  });

  it('renders one matching speed string across ComposerUsageStats and TokenUsagePanel', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const getStats = vi.fn().mockResolvedValue(multiModelStats());
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ComposerUsageStats
            sessionId="s-align"
            loadStats={getStats}
            running={false}
            currentModel="deepseek-flash(anthropic)"
            currentModelSessionId="s-align"
          />
          <TokenUsagePanel
            sessionActions={{ getStats }}
            sessionId="s-align"
            currentModel="deepseek-flash(anthropic)"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const composerButton = container.querySelector(
      '[data-web-shell-composer-usage] button',
    );
    expect(composerButton?.textContent).toContain('200 tok/s');
    const hero = section(container, 'hero');
    const speedCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('Output speed'),
    );
    expect(speedCard?.textContent).toBe('Output speed200 tok/s');
  });

  it('forwards currentModel through ManagedUsageTab into TokenUsagePanel hero speed', async () => {
    const base = diagnosticStats.statistics!;
    const keyA = 'a'.repeat(64);
    const keyB = 'b'.repeat(64);
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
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
            source: 'main' as const,
            modelKey: keyA,
            at: 5_000,
            outcome: 'success' as const,
            durationMs: 1_100,
            ttftMs: 100,
            generationMs: 1_000,
            outputTokens: 50,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
          {
            executionId: 'e-b',
            source: 'main' as const,
            modelKey: keyB,
            at: 2_000,
            outcome: 'success' as const,
            durationMs: 600,
            ttftMs: 100,
            generationMs: 500,
            outputTokens: 150,
            failureKind: null,
            statusCode: null,
            backoffRetryOrdinal: 0,
          },
        ],
      },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ManagedUsageTab
            diagnostics={{ getStatistics } as never}
            sessionId="s1"
            clientId="c1"
            currentModel="model-b"
          />
        </I18nProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const hero = section(container, 'hero');
    const speedCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('Output speed'),
    ) as HTMLElement | undefined;
    expect(speedCard?.textContent).toBe('Output speed250 tok/s');
    expect(speedCard?.getAttribute('title')).toContain(
      'model-b · Recent 1 main request (incl. TTFT): 250 tok/s',
    );
    expect(speedCard?.getAttribute('aria-label')).toContain('model-b');
    const firstTokenCard = Array.from(hero.children).find((node) =>
      node.textContent?.startsWith('First token'),
    );
    expect(firstTokenCard?.textContent).toBe('First token100ms');
  });
});
