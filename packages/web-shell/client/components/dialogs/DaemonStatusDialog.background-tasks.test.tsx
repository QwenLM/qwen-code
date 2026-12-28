// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { cleanupReact, mountReact } from '../../test/reactHarness';
import { makeDaemonStatusReport } from './daemon-status-test-fixtures';
import { DaemonStatusDialog } from './DaemonStatusDialog';

const emptyFull = {
  sessions: [],
  acpConnections: [],
  workspace: {},
  auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
};
const summaryReport = makeDaemonStatusReport({ detail: 'summary' });
const staleDetails = makeDaemonStatusReport({
  detail: 'full',
  full: emptyFull,
});
const reloadFull = vi.fn();
const client = { closeSession: vi.fn(), cancel: vi.fn() };
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useWorkspace: () => ({
    client,
    baseUrl: 'http://localhost',
    status: 'connected',
  }),
  useWorkspaceActions: () => ({ loadUsageDashboard: async () => ({}) }),
  useStatusReport: ({ detail }: { detail: string }) =>
    detail === 'full'
      ? { report: staleDetails, reload: reloadFull }
      : { report: summaryReport, reload: vi.fn() },
}));
vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

afterEach(cleanupReact);

it.each([false, true])(
  'uses the current summary for task visibility (%s) even with an empty older list',
  (visible) => {
    summaryReport.generatedAt = '2026-07-04T08:01:00.000Z';
    summaryReport.runtime.activity = {
      activePrompts: 0,
      runningBackgroundTaskSessions: 1,
      backgroundOnlySessions: 1,
      hasInspectableBackgroundSessions: visible,
      lastActivityAt: null,
      idleSinceMs: null,
    };
    const root = mountReact(
      <I18nProvider language="en">
        <DaemonStatusDialog />
      </I18nProvider>,
    );
    const get = (id: string) =>
      root.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    expect(get('daemon-runtime-background-tasks').textContent).toBe(
      '1 (1 background-only)',
    );
    expect(
      !!root.querySelector(
        '[data-testid="daemon-runtime-background-tasks-jump"]',
      ),
    ).toBe(visible);
    if (visible) {
      reloadFull.mockClear();
      act(() => get('daemon-runtime-background-tasks-jump').click());
      expect(reloadFull).toHaveBeenCalledOnce();
      expect(
        root.querySelector('[data-daemon-section="sessions"]'),
      ).not.toBeNull();
    }
  },
);

it('jumps to sessions with tasks for older daemons and offers Release only on idle sessions', () => {
  summaryReport.generatedAt = '2026-07-04T08:01:00.000Z';
  summaryReport.runtime.activity = {
    activePrompts: 1,
    runningBackgroundTaskSessions: 2,
    backgroundOnlySessions: 1,
    lastActivityAt: null,
    idleSinceMs: null,
  };
  staleDetails.full = {
    ...emptyFull,
    sessions: ['mixed', 'bg', 'idle'].map((sessionId) => ({
      sessionId,
      workspaceCwd: '/work',
      createdAt: staleDetails.generatedAt,
      clientCount: 0,
      subscriberCount: 0,
      attachCount: 0,
      lastEventId: 0,
      pendingPromptCount: 0,
      pendingPermissionCount: 0,
      hasActivePrompt: sessionId === 'mixed',
      hasRunningBackgroundTasks: sessionId !== 'idle',
    })),
  };
  reloadFull.mockClear();
  const root = mountReact(
    <I18nProvider language="en">
      <DaemonStatusDialog />
    </I18nProvider>,
  );
  const get = (id: string) =>
    root.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  expect(get('daemon-runtime-background-tasks').textContent).toBe(
    '2 (1 background-only)',
  );
  expect(reloadFull).not.toHaveBeenCalled();
  act(() => get('daemon-runtime-background-tasks-jump').click());
  expect(reloadFull).toHaveBeenCalledOnce();
  expect(
    get('diagnostics-session-filter-background').getAttribute('aria-pressed'),
  ).toBe('true');
  expect(get('diagnostics-session-row-idle')).toBeNull();
  expect(get('diagnostics-session-row-mixed').textContent).toContain(
    'Stop turn',
  );
  expect(get('diagnostics-session-row-bg').textContent).not.toMatch(
    /Release|Stop turn/,
  );
  act(() => get('diagnostics-session-filter-releasable').click());
  expect(get('diagnostics-session-row-idle').textContent).toContain('Release');
  expect(get('diagnostics-session-row-bg')).toBeNull();
});
