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
  DaemonModelHealthResponse,
  DaemonModelRouteHealth,
} from '@qwen-code/sdk/daemon';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  DaemonModelPerformanceSection,
  sortDaemonModelPerformanceRoutes,
  type DaemonModelPerformanceClient,
} from './DaemonModelPerformanceSection';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const NOW = 1_700_000_000_000;

function makeRoute(
  overrides: Partial<DaemonModelRouteHealth> & {
    routeKey: string;
    modelId: string;
  },
): DaemonModelRouteHealth {
  return {
    authType: 'openai',
    source: 'local',
    status: 'healthy',
    activeSessions: 0,
    updatedAt: NOW - 5_000,
    ...overrides,
  };
}

function makeResponse(
  routes: DaemonModelRouteHealth[],
): DaemonModelHealthResponse {
  return {
    v: 1,
    generatedAt: NOW,
    windowMs: 900_000,
    activeSessionWindowMs: 300_000,
    routes,
  };
}

describe('DaemonModelPerformanceSection', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root?.unmount());
      root = null;
    }
    if (container) {
      container.remove();
      container = null;
    }
  });

  function mount(
    client?: DaemonModelPerformanceClient,
    language: WebShellLanguage = 'en',
  ): HTMLDivElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    container = host;
    root = createRoot(host);
    act(() => {
      root?.render(
        <I18nProvider language={language}>
          <DaemonModelPerformanceSection client={client} />
        </I18nProvider>,
      );
    });
    return host;
  }

  it('fetches once on mount, renders all columns including TTFT P50/P95, retry rate, cache hit, and 24h baseline, and supports manual refresh', async () => {
    const routes: DaemonModelRouteHealth[] = [
      makeRoute({
        routeKey: 'openai/fast-provider#a',
        modelId: 'deepseek-v4.1-flash',
        endpointHost: 'fast.provider.example',
        source: 'provider',
        status: 'healthy',
        outputTokensPerSec: 118,
        ttftP50Ms: 320,
        ttftP95Ms: 950,
        errorRate: 0.01,
        retryRate: 0.04,
        cacheReadRate: 0.82,
        requests: 100,
        errors: 1,
        retries: 4,
        activeSessions: 5,
      }),
      makeRoute({
        routeKey: 'anthropic/quota-403#b',
        modelId: 'claude-opus',
        endpointHost: 'idealab.example',
        source: 'provider',
        status: 'unhealthy',
        localFaultOverride: true,
        activeSessions: 1,
        lastError: {
          at: NOW - 10_000,
          statusCode: 403,
          failureReason: 'permission_denied',
        },
        local: {
          source: 'local',
          status: 'unhealthy',
          errorRate: 1,
          retryRate: 0,
          requests: 2,
          errors: 2,
          retries: 0,
          updatedAt: NOW - 10_000,
        },
      }),
      makeRoute({
        routeKey: 'openai/baseline-only#c',
        modelId: 'qwen3-coder',
        endpointHost: 'dashscope.example',
        source: 'local',
        status: 'unknown',
        activeSessions: 0,
        updatedAt: NOW - 1_800_000,
        baseline: {
          windowMs: 86_400_000,
          updatedAt: NOW - 1_800_000,
          outputTokensPerSec: 64,
          ttftP50Ms: 480,
          ttftP95Ms: 1300,
          errorRate: 0.05,
          retryRate: 0.1,
          cacheReadRate: 0.75,
          requests: 20,
          sampleCount: 19,
        },
      }),
    ];

    const daemonModelHealth = vi.fn(async () => makeResponse(routes));
    const host = mount({ daemonModelHealth }, 'zh-CN');

    await act(async () => {
      await Promise.resolve();
    });

    expect(daemonModelHealth).toHaveBeenCalledTimes(1);
    expect(daemonModelHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(daemonModelHealth.mock.calls[0]?.[0]?.refresh).toBeUndefined();

    // No <h3> may wrap a <button> (Dialog a11y invariant).
    for (const h3 of host.querySelectorAll('h3')) {
      expect(h3.querySelector('button')).toBeNull();
    }

    const rows = Array.from(
      host.querySelectorAll<HTMLTableRowElement>('tbody tr'),
    );
    expect(rows).toHaveLength(3);
    // Default order: healthy -> unknown (baseline) -> unhealthy
    expect(rows.map((r) => r.getAttribute('data-model-perf-route'))).toEqual([
      'openai/fast-provider#a',
      'openai/baseline-only#c',
      'anthropic/quota-403#b',
    ]);

    const fastText = rows[0]?.textContent ?? '';
    expect(fastText).toContain('deepseek-v4.1-flash');
    expect(fastText).toContain('fast.provider.example');
    expect(fastText).toContain('Provider');
    expect(fastText).toContain('118 tok/s');
    expect(fastText).toContain('320ms / 950ms');
    expect(fastText).toContain('1% / 4%');
    expect(fastText).toContain('82%');
    expect(fastText).toContain('5');

    const baseRow = rows[1]!;
    expect(baseRow.getAttribute('data-model-perf-baseline')).toBe('true');
    expect(baseRow.getAttribute('data-model-perf-status')).toBe('unknown');
    expect(baseRow.textContent).toContain('24h 基线');
    expect(baseRow.textContent).toContain('暂无实时');
    expect(baseRow.textContent).toContain('~64 tok/s');
    expect(baseRow.textContent).toContain('~480ms / 1.3s');
    expect(baseRow.textContent).toContain('~5% / 10%');
    expect(baseRow.textContent).toContain('~75%');

    const faultText = rows[2]?.textContent ?? '';
    expect(faultText).toContain('本机故障');
    expect(faultText).toContain('403');
    expect(faultText).toContain('无权限/额度');
    expect(faultText).toContain('100% / 0%');

    // Manual refresh passes refresh: true.
    const refreshBtn = host.querySelector<HTMLButtonElement>(
      '[data-model-perf-refresh]',
    )!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
    });
    expect(daemonModelHealth).toHaveBeenCalledTimes(2);
    expect(daemonModelHealth).toHaveBeenLastCalledWith(
      expect.objectContaining({ refresh: true }),
    );
  });

  it('switches sort orders across speed, TTFT, errorRate, and activeSessions', async () => {
    const slowBusy = makeRoute({
      routeKey: 'openai/slow-busy',
      modelId: 'slow-busy',
      status: 'degraded',
      outputTokensPerSec: 15,
      ttftP50Ms: 2200,
      errorRate: 0.25,
      activeSessions: 9,
    });
    const fastLowTtft = makeRoute({
      routeKey: 'openai/fast-low-ttft',
      modelId: 'fast-low-ttft',
      status: 'healthy',
      outputTokensPerSec: 120,
      ttftP50Ms: 280,
      errorRate: 0,
      activeSessions: 2,
    });
    const failingHighErr = makeRoute({
      routeKey: 'openai/failing',
      modelId: 'failing',
      status: 'unhealthy',
      outputTokensPerSec: 50,
      ttftP50Ms: 600,
      errorRate: 0.9,
      activeSessions: 1,
    });

    const daemonModelHealth = vi.fn(async () =>
      makeResponse([slowBusy, failingHighErr, fastLowTtft]),
    );
    const host = mount({ daemonModelHealth }, 'en');
    await act(async () => {
      await Promise.resolve();
    });

    const getOrder = () =>
      Array.from(host.querySelectorAll<HTMLTableRowElement>('tbody tr')).map(
        (r) => r.getAttribute('data-model-perf-route'),
      );

    expect(getOrder()).toEqual([
      'openai/fast-low-ttft',
      'openai/slow-busy',
      'openai/failing',
    ]);

    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-model-perf-sort="errorRate"]')!
        .click();
    });
    expect(getOrder()).toEqual([
      'openai/failing',
      'openai/slow-busy',
      'openai/fast-low-ttft',
    ]);

    act(() => {
      host
        .querySelector<HTMLButtonElement>(
          '[data-model-perf-sort="activeSessions"]',
        )!
        .click();
    });
    expect(getOrder()).toEqual([
      'openai/slow-busy',
      'openai/fast-low-ttft',
      'openai/failing',
    ]);

    act(() => {
      host
        .querySelector<HTMLButtonElement>('[data-model-perf-sort="ttft"]')!
        .click();
    });
    expect(getOrder()).toEqual([
      'openai/fast-low-ttft',
      'openai/failing',
      'openai/slow-busy',
    ]);

    // Also verify pure sort helper for speed directly.
    expect(
      sortDaemonModelPerformanceRoutes(
        [slowBusy, failingHighErr, fastLowTtft],
        'speed',
      ).map((r) => r.routeKey),
    ).toEqual(['openai/fast-low-ttft', 'openai/failing', 'openai/slow-busy']);
  });

  it('renders empty state, error state, and omits section when client has no daemonModelHealth', async () => {
    // Missing client -> renders nothing safely.
    const emptyClientHost = mount(undefined, 'en');
    expect(emptyClientHost.innerHTML).toBe('');
    act(() => root?.unmount());
    root = null;
    emptyClientHost.remove();

    // Empty routes -> shows empty hint.
    const emptyHost = mount(
      { daemonModelHealth: vi.fn(async () => makeResponse([])) },
      'en',
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(emptyHost.textContent).toContain('No model routes recorded yet');
    act(() => root?.unmount());
    root = null;
    emptyHost.remove();

    // Rejected fetch -> shows alert without crashing.
    const errorHost = mount(
      {
        daemonModelHealth: vi.fn(async () => {
          throw new Error('daemon unreachable');
        }),
      },
      'zh-TW',
    );
    await act(async () => {
      await Promise.resolve();
    });
    const alert = errorHost.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain('載入模型路由效能資料失敗');
    expect(alert?.textContent).toContain('daemon unreachable');
    act(() => root?.unmount());
    root = null;
    errorHost.remove();

    // Malformed 200 payload -> shows alert rather than a fabricated empty snapshot.
    const malformedHost = mount(
      {
        daemonModelHealth: vi.fn(
          async () =>
            ({
              v: 1,
              generatedAt: NOW,
              windowMs: 0,
              activeSessionWindowMs: 0,
              routes: 'broken',
            }) as unknown as DaemonModelHealthResponse,
        ),
      },
      'en',
    );
    await act(async () => {
      await Promise.resolve();
    });
    const malformedAlert = malformedHost.querySelector('[role="alert"]');
    expect(malformedAlert?.textContent).toContain(
      'Failed to load model route performance',
    );
    expect(malformedAlert?.textContent).toContain(
      'Invalid daemon model health snapshot',
    );
    expect(malformedHost.textContent).not.toContain(
      'No model routes recorded yet',
    );
  });
});
