// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseReport = makeDaemonStatusReport();

type HookState = {
  report: ReturnType<typeof makeDaemonStatusReport> | undefined;
  loading: boolean;
  error: Error | undefined;
};

let summaryState: HookState;
let fullState: HookState;

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    baseUrl: 'http://localhost:4170',
    status: 'connected',
  }),
  useWorkspaceActions: () => ({
    loadUsageDashboard: vi.fn(async () => undefined),
  }),
  useUsageDashboard: () => ({
    dashboard: undefined,
    loading: false,
    error: undefined,
    reload: vi.fn(async () => undefined),
  }),
  useStatusReport: (options: { detail?: string } = {}) =>
    options.detail === 'full'
      ? {
          ...fullState,
          data: fullState.report,
          reload: vi.fn(async () => undefined),
        }
      : {
          ...summaryState,
          data: summaryState.report,
          reload: vi.fn(async () => undefined),
        },
}));

vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

const { DaemonStatusDialog } = await import('./DaemonStatusDialog');
const { StandaloneContext } = await import('../../config/standalone');

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function mountDialog(): void {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <StandaloneContext.Provider value>
        <I18nProvider language="en">
          <DaemonStatusDialog />
        </I18nProvider>
      </StandaloneContext.Provider>,
    );
  });
}

function openDiagnostics(): void {
  const tabs = container!.querySelectorAll('[role="tab"]');
  const diagnosticsTab = tabs[tabs.length - 1];
  if (!diagnosticsTab) throw new Error('Diagnostics tab not found');
  act(() => {
    diagnosticsTab.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

beforeEach(() => {
  summaryState = { report: undefined, loading: false, error: undefined };
  fullState = { report: undefined, loading: false, error: undefined };
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('LogsAndStartupCard freshness arbitration', () => {
  it('keeps a newer degraded summary visible while still showing full-only log details', () => {
    summaryState = {
      report: makeDaemonStatusReport({
        generatedAt: '2026-12-11T08:05:00.000Z',
        daemon: {
          ...baseReport.daemon,
          logHealth: 'degraded',
          logMode: 'fallback',
          startup: {
            processToListenMs: 750,
            runQwenServeToListenMs: 320,
          },
        },
      }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...makeDaemonStatusReport({
          generatedAt: '2026-12-11T08:00:00.000Z',
          daemon: {
            ...baseReport.daemon,
            logHealth: 'ok',
            logMode: 'stable',
            logPath: '/var/log/qwen/daemon.log',
            logDroppedRecords: 12,
            logDroppedBytes: 4096,
            logIssues: ['write_failed'],
            startup: { processToListenMs: 900 },
          },
        }),
        detail: 'full',
      },
      loading: false,
      error: undefined,
    };

    mountDialog();
    openDiagnostics();

    const text = container!.textContent ?? '';
    expect(text).toContain('Logging & startup');
    expect(text).toContain('Degraded');
    expect(text).toContain('fallback');
    expect(text).not.toContain('stable');
    expect(text).toContain('750ms');
    expect(text).toContain('320ms');
    expect(text).not.toContain('900ms');
    expect(text).toContain('/var/log/qwen/daemon.log');
    expect(text).toContain('12 / 4.0 KB');
    expect(text).toContain('write_failed');
  });

  it('falls back to the full daemon when an equally-timed older summary omits log fields', () => {
    const generatedAt = '2026-12-11T08:00:00.000Z';
    summaryState = {
      report: makeDaemonStatusReport({ generatedAt }),
      loading: false,
      error: undefined,
    };
    fullState = {
      report: {
        ...makeDaemonStatusReport({
          generatedAt,
          daemon: {
            ...baseReport.daemon,
            logHealth: 'degraded',
            logMode: 'fallback',
            logPath: '/var/log/qwen/tie.log',
          },
        }),
        detail: 'full',
      },
      loading: false,
      error: undefined,
    };

    mountDialog();
    openDiagnostics();

    const text = container!.textContent ?? '';
    expect(text).toContain('Daemon logging');
    expect(text).toContain('Degraded');
    expect(text).toContain('fallback');
    expect(text).toContain('/var/log/qwen/tie.log');
  });
});
