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
import { ComposerUsageStats } from '../ComposerUsageStats';
import { ManagedRightPanel } from './ManagedRightPanel';
import { diagnosticStats } from './managed-diagnostics.test-fixtures';
import {
  flushManagedPanel as flush,
  stubMatchMedia,
} from './managed-right-panel.test-helpers';
import type { ManagedAgentProvider } from './managed-agent-provider';

describe('V4 usage polling isolation and shared right-panel entry', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    stubMatchMedia(true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('stops ComposerUsageStats background polling immediately when active becomes false', async () => {
    const loadStats = vi.fn().mockResolvedValue({
      sessionId: 's-1',
      promptCount: 1,
      models: {
        m1: {
          api: { totalRequests: 1, totalErrors: 0, totalLatencyMs: 3_200 },
          tokens: {
            prompt: 1_000,
            candidates: 200,
            total: 1_200,
            cached: 0,
            thoughts: 0,
          },
          generation: {
            timedRequests: 1,
            totalTtftMs: 1_200,
            totalGenerationDurationMs: 2_000,
            totalThroughputOutputTokens: 200,
            totalOutputSpeedTokens: 200,
            totalOutputSpeedDurationMs: 3_200,
          },
        },
      },
    });

    const renderStats = async (active: boolean) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ComposerUsageStats
              sessionId="s-1"
              loadStats={loadStats}
              running
              active={active}
            />
          </I18nProvider>,
        );
        await Promise.resolve();
      });
    };

    await renderStats(true);
    expect(loadStats).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('63 tok/s');

    // Switching away to Daemon mode sets active=false -> zero polls over 60s.
    await renderStats(false);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(loadStats).toHaveBeenCalledTimes(1);

    // Returning to Managed mode resumes polling cleanly.
    await renderStats(true);
    expect(loadStats).toHaveBeenCalledTimes(2);
  });

  it('halts ManagedRightPanel usage tab polling while interactive is false', async () => {
    const getStatistics = vi.fn().mockResolvedValue({
      ...diagnosticStats,
      sessionId: 's-usage-1',
    });
    const provider = {
      storageKey: 'v4-host',
      diagnostics: {
        getStatistics,
        getContextUsage: vi.fn(),
        listActivity: vi.fn(),
        getActivityStatistics: vi.fn(),
        listAgentTrace: vi.fn(),
      },
    } as unknown as ManagedAgentProvider;

    const renderPanel = async (interactive: boolean) => {
      await act(async () => {
        root.render(
          <I18nProvider language="en">
            <ManagedRightPanel
              provider={provider}
              capabilities={{
                canSend: true,
                canCancel: false,
                diagnostics: true,
              }}
              running
              sessionId="s-usage-1"
              clientId="c1"
              initialKind="usage"
              interactive={interactive}
              onClose={vi.fn()}
            />
          </I18nProvider>,
        );
        await flush();
      });
    };

    await renderPanel(true);
    const callsWhileActive = getStatistics.mock.calls.length;
    expect(callsWhileActive).toBeGreaterThanOrEqual(1);

    await renderPanel(false);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await flush();
    });
    expect(getStatistics.mock.calls.length).toBe(callsWhileActive);
  });
});
