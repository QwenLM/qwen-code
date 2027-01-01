// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonLogsQuery,
  DaemonLogsResponse,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../../i18n';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const getDaemonLogsMock =
  vi.fn<
    (
      query?: DaemonLogsQuery,
      signal?: AbortSignal,
    ) => Promise<DaemonLogsResponse>
  >();

const summaryReport = makeDaemonStatusReport({
  generatedAt: '2026-12-26T00:00:00.000Z',
  status: 'ok',
  issues: [],
});

const workspaceState = {
  baseUrl: 'http://localhost:4170',
  status: 'connected' as const,
  client: {
    getDaemonLogs: getDaemonLogsMock,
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

describe('DaemonStatusDialog logs viewer mounting', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    getDaemonLogsMock.mockReset();
    getDaemonLogsMock.mockResolvedValue({
      available: true,
      mode: 'stable',
      health: 'ok',
      truncated: false,
      totalMatched: 1,
      returnedCount: 1,
      fileSizeBytes: 128,
      generatedAt: '2026-12-26T00:00:00.000Z',
      entries: [
        {
          timestamp: '2026-12-26T00:00:01.000Z',
          level: 'INFO',
          message: 'runId=r1 ready',
          raw: '2026-12-26T00:00:01.000Z [INFO] [DAEMON] runId=r1 ready',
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

  it('mounts the logs card outside the full-report gate and wires the daemon client', async () => {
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

    // Summary-only report (no fullReport.full) must still expose the logs card.
    const diagnosticsTab = container.querySelector<HTMLButtonElement>(
      '#daemon-tab-diagnostics',
    );
    expect(diagnosticsTab).not.toBeNull();
    await act(async () => {
      diagnosticsTab!.click();
      await Promise.resolve();
    });

    const section = container.querySelector('[data-daemon-section="logs"]');
    const viewer = section?.querySelector('[data-daemon-logs-viewer]');
    expect(viewer).not.toBeNull();

    const toggle = Array.from(viewer!.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'View recent logs',
    );
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle!.click();
      await Promise.resolve();
    });

    expect(getDaemonLogsMock).toHaveBeenCalledTimes(1);
    expect(getDaemonLogsMock).toHaveBeenCalledWith(
      { tailLines: 200 },
      expect.any(AbortSignal),
    );
    expect(container.textContent).toContain('runId=r1 ready');
  });
});
