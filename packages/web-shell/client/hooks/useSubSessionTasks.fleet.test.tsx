// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonSessionSubSessionTaskStatus,
  DaemonSessionSummary,
} from '@qwen-code/sdk/daemon';
import { I18nProvider } from '../i18n';

const harness = vi.hoisted(() => {
  const cancelMock = vi.fn(async () => {});
  const getTasksMock = vi.fn(async () => ({
    sessionId: 'parent-1',
    subSessions: [] as DaemonSessionSubSessionTaskStatus[],
  }));
  const peekSessionSummary = vi.fn<
    (sessionId: string, cwd?: string) => DaemonSessionSummary | undefined
  >(() => undefined);
  const subscribeWorkspacePages = vi.fn(() => () => {});
  const client = { cancel: cancelMock };
  const workspaceValue = { client };
  const actionsValue = { getTasks: getTasksMock };
  const ownerGuardValue = {
    capture: () => ({ isCurrent: () => true }),
  };
  return {
    cancelMock,
    getTasksMock,
    peekSessionSummary,
    subscribeWorkspacePages,
    workspaceValue,
    actionsValue,
    ownerGuardValue,
  };
});

vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useActions: () => harness.actionsValue,
  useDaemonSessionOwnerGuard: () => harness.ownerGuardValue,
  useWorkspace: () => harness.workspaceValue,
  useWorkspaceEventSignals: () => ({ subSessionTaskVersions: {} }),
}));

vi.mock('../session-catalog/session-catalog-store', () => ({
  getSessionCatalogStore: () => ({
    peekSessionSummary: harness.peekSessionSummary,
    subscribeWorkspacePages: harness.subscribeWorkspacePages,
  }),
}));

const { useEnvironmentSubSessions } = await import('./useSubSessionTasks');

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  harness.cancelMock.mockReset().mockResolvedValue(undefined);
  harness.getTasksMock.mockReset();
  harness.peekSessionSummary.mockReset();
  harness.subscribeWorkspacePages.mockClear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useEnvironmentSubSessions fleet wiring', () => {
  it('enriches from cached catalog store, deduplicates concurrent cancels, skips remote daemonLink, and wires banner panel opener', async () => {
    const localTask: DaemonSessionSubSessionTaskStatus = {
      kind: 'session',
      id: 'sub-local',
      sessionId: 'child-local',
      workspaceCwd: '/work/qwen-code',
      label: 'Local Worker',
      status: 'running',
      startTime: 1,
      runtimeMs: 100,
      byPerson: false,
    };
    const remoteTask: DaemonSessionSubSessionTaskStatus = {
      kind: 'session',
      id: 'sub-remote',
      sessionId: 'child-remote',
      workspaceCwd: '/remote/repo',
      daemonLink: 'devbox',
      label: 'Remote Worker',
      status: 'running',
      startTime: 2,
      runtimeMs: 50,
      byPerson: false,
    };

    harness.getTasksMock.mockResolvedValue({
      sessionId: 'parent-1',
      subSessions: [localTask, remoteTask],
    });
    harness.peekSessionSummary.mockImplementation((sessionId) =>
      sessionId === 'child-local'
        ? {
            sessionId: 'child-local',
            workspaceCwd: '/work/qwen-code',
            branch: { name: 'feat/fleet' },
          }
        : undefined,
    );

    let resolveCancel!: () => void;
    harness.cancelMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveCancel = resolve;
        }),
    );

    const setOpen = vi.fn();
    const persistOpen = vi.fn();
    let latest!: ReturnType<typeof useEnvironmentSubSessions>;

    function Probe() {
      latest = useEnvironmentSubSessions({
        connection: {
          sessionId: 'parent-1',
          status: 'connected',
          workspaceCwd: '/work/qwen-code',
          capabilities: { features: ['session_sub_session_send'] },
        },
        refreshKey: 0,
        workspaceCwd: '/work/qwen-code',
        logicalSessionKey: 'parent-1',
        artifactPanelOpenRef: { current: false },
        environmentOpenRef: {
          current: { sessionKey: 'parent-1', open: false },
        },
        preserveEnvironmentPanelRef: { current: false },
        openLocal: vi.fn(),
        openRemote: vi.fn(),
        setEnvironmentPanelOpen: setOpen,
        persistEnvironmentPanelOpen: persistOpen,
      });
      return null;
    }

    await act(async () => {
      root.render(
        <I18nProvider language="en">
          <Probe />
        </I18nProvider>,
      );
    });

    expect(
      latest.props.subSessionCatalogSummaries.get('child-local')?.branch?.name,
    ).toBe('feat/fleet');
    expect(latest.props.subSessionCatalogSummaries.has('child-remote')).toBe(
      false,
    );

    // Banner panel opener persists + opens
    latest.banner.onOpenPanel?.();
    expect(persistOpen).toHaveBeenCalledWith(true);
    expect(setOpen).toHaveBeenCalledWith(true);

    // Remote launch cancel is a no-op
    await act(async () => {
      await latest.props.onCancelSubSession?.(remoteTask);
    });
    expect(harness.cancelMock).not.toHaveBeenCalled();

    // Concurrent local cancel clicks coalesce to one request
    await act(async () => {
      const p1 = latest.props.onCancelSubSession?.(localTask);
      const p2 = latest.props.onCancelSubSession?.(localTask);
      resolveCancel();
      await Promise.all([p1, p2]);
    });
    expect(harness.cancelMock).toHaveBeenCalledTimes(1);
    expect(harness.cancelMock).toHaveBeenCalledWith('child-local', undefined, {
      cancelReason: 'user',
    });
  });
});
