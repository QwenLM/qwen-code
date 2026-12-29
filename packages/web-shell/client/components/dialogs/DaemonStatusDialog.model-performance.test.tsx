// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonModelHealthResponse } from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const daemonModelHealthMock =
  vi.fn<
    (options?: {
      refresh?: boolean;
      signal?: AbortSignal;
    }) => Promise<DaemonModelHealthResponse>
  >();

const summaryReport = makeDaemonStatusReport({
  generatedAt: '2026-12-19T10:00:00.000Z',
  status: 'ok',
  issues: [],
});

const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
  client: {
    daemonModelHealth: daemonModelHealthMock,
  },
};

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => workspaceState,
  useWorkspaceActions: () => ({
    loadUsageDashboard: vi.fn(async () => undefined),
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: () => ({
    report: summaryReport,
    data: summaryReport,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

vi.mock('../OAuthSessionCard', () => ({
  OAuthSessionCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

describe('DaemonStatusDialog model performance tab gating', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    daemonModelHealthMock.mockReset();
    daemonModelHealthMock.mockResolvedValue({
      v: 1,
      generatedAt: 1_700_000_000_000,
      windowMs: 900_000,
      activeSessionWindowMs: 300_000,
      routes: [
        {
          routeKey: 'openai/deepseek-v4.1-flash#gw',
          authType: 'openai',
          modelId: 'deepseek-v4.1-flash',
          endpointHost: 'gw.example',
          source: 'local',
          status: 'healthy',
          outputTokensPerSec: 92,
          ttftP50Ms: 350,
          ttftP95Ms: 880,
          errorRate: 0,
          retryRate: 0.05,
          cacheReadRate: 0.76,
          activeSessions: 2,
          updatedAt: 1_700_000_000_000,
        },
      ],
    });
  });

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

  it('fetches daemonModelHealth only when the Metrics tab becomes active', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root?.render(
        <StandaloneContext.Provider value={true}>
          <I18nProvider language="en">
            <DaemonStatusDialog />
          </I18nProvider>
        </StandaloneContext.Provider>,
      );
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Overview tab is active by default: model health must not be queried yet.
    expect(daemonModelHealthMock).not.toHaveBeenCalled();
    expect(
      container.querySelector('[data-daemon-section="model-performance"]'),
    ).toBeNull();

    // Activate Metrics tab: fetches once and renders the comparison table.
    const metricsTab = container.querySelector<HTMLButtonElement>(
      '#daemon-tab-metrics',
    )!;
    await act(async () => {
      metricsTab.click();
      await Promise.resolve();
    });

    expect(daemonModelHealthMock).toHaveBeenCalledTimes(1);
    const section = container.querySelector(
      '[data-daemon-section="model-performance"]',
    );
    expect(section).not.toBeNull();
    expect(section?.textContent).toContain('deepseek-v4.1-flash');
    expect(section?.textContent).toContain('92 tok/s');
    expect(section?.textContent).toContain('350ms / 880ms');
    expect(section?.textContent).toContain('76%');
  });
});
