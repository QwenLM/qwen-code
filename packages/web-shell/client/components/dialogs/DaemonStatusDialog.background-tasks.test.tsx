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

const report = makeDaemonStatusReport();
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
      ? { report, reload: reloadFull }
      : {
          report: {
            ...report,
            full: undefined,
            generatedAt: '2026-07-04T08:01:00Z',
          },
          reload: vi.fn(),
        },
}));
vi.mock('../RemoteAccessSettingsCard', () => ({
  RemoteAccessSettingsCard: () => null,
}));

afterEach(cleanupReact);

it('keeps the global count without a dead jump for internal-only tasks', () => {
  report.runtime.activity = {
    activePrompts: 0,
    runningBackgroundTaskSessions: 1,
    backgroundOnlySessions: 1,
    lastActivityAt: null,
    idleSinceMs: null,
  };
  report.full = {
    sessions: [],
    acpConnections: [],
    workspace: {},
    auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
  };
  const root = mountReact(
    <I18nProvider language="en">
      <DaemonStatusDialog />
    </I18nProvider>,
  );
  expect(
    root.querySelector('[data-testid="daemon-runtime-background-tasks"]')
      ?.textContent,
  ).toBe('1 (1 background-only)');
  expect(
    root.querySelector('[data-testid="daemon-runtime-background-tasks-jump"]'),
  ).toBeNull();
});

it('jumps to sessions with tasks and offers Release only on idle sessions', () => {
  report.runtime.activity = {
    activePrompts: 1,
    runningBackgroundTaskSessions: 2,
    backgroundOnlySessions: 1,
    lastActivityAt: null,
    idleSinceMs: null,
  };
  report.full = {
    sessions: ['mixed', 'bg', 'idle'].map((sessionId) => ({
      sessionId,
      workspaceCwd: '/work',
      createdAt: report.generatedAt,
      clientCount: 0,
      subscriberCount: 0,
      attachCount: 0,
      lastEventId: 0,
      pendingPromptCount: 0,
      pendingPermissionCount: 0,
      hasActivePrompt: sessionId === 'mixed',
      hasRunningBackgroundTasks: sessionId !== 'idle',
    })),
    acpConnections: [],
    workspace: {},
    auth: { supportedDeviceFlowProviders: [], pendingDeviceFlowCount: 0 },
  };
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
