// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DaemonHttpError, type DaemonClient } from '@qwen-code/sdk/daemon';
import {
  SESSION_LIVE_STATE_POLL_MS,
  useWorkspaceSessionLiveState,
} from './workspace-session-live-state';

function makeBatchSnapshot(cwd: string, revision = 1) {
  return {
    workspace: cwd,
    workspaceId: `ws-${cwd}`,
    cwd,
    v: 1 as const,
    catalogVersion: { generation: 'gen-1', revision },
    sessions: [
      {
        sessionId: `session-${cwd}`,
        clientCount: 0,
        hasActivePrompt: false,
        isWaitingForPermission: false,
        isWaitingForUserQuestion: false,
        updatedAt: '2026-12-14T00:00:00.000Z',
      },
    ],
  };
}

function makeClient(
  getSessionsLiveState: ReturnType<typeof vi.fn>,
  getWorkspaceSessionLiveState: ReturnType<typeof vi.fn>,
): DaemonClient {
  return {
    getSessionsLiveState,
    getWorkspaceSessionLiveState,
    workspaceByCwd: vi.fn((cwd: string) => ({
      listWorkspaceSessionsPage: vi.fn().mockResolvedValue({
        sessions: [
          {
            sessionId: `session-${cwd}`,
            workspaceCwd: cwd,
            displayName: 'Session',
            clientCount: 0,
            hasActivePrompt: false,
          },
        ],
      }),
      listSessionGroups: vi
        .fn()
        .mockResolvedValue({ groups: [], colorOptions: [] }),
    })),
  } as unknown as DaemonClient;
}

describe('useWorkspaceSessionLiveState adaptive batch limit', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T00:00:00.000Z'));
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends one single POST /sessions/live-state per cycle for 23 workspaces when capabilities advertise maxBatchWorkspaces=100', async () => {
    const cwds = Array.from({ length: 23 }, (_, i) => `/work/ws-${i + 1}`);
    const getSessionsLiveState = vi
      .fn()
      .mockImplementation(async (req: { workspaces: string[] }) => ({
        workspaces: req.workspaces.map((cwd) => makeBatchSnapshot(cwd)),
      }));
    const getSingle = vi
      .fn()
      .mockImplementation(async (cwd: string) => makeBatchSnapshot(cwd));
    const client = makeClient(getSessionsLiveState, getSingle);

    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        batchEnabled: true,
        maxBatchWorkspaces: 100,
        workspaceCwds: cwds,
        groupWorkspaceCwds: [],
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
    expect(getSessionsLiveState.mock.calls[0]![0].workspaces).toHaveLength(23);
    const singleCallsAfterMount = getSingle.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(getSessionsLiveState).toHaveBeenCalledTimes(2);
    expect(getSessionsLiveState.mock.calls[1]![0].workspaces).toHaveLength(23);
    expect(getSingle).toHaveBeenCalledTimes(singleCallsAfterMount);
  });

  it('chunks 101 workspaces into 100-batch POST + 1 single GET when maxBatchWorkspaces=100', async () => {
    const cwds = Array.from({ length: 101 }, (_, i) => `/work/ws-${i + 1}`);
    const getSessionsLiveState = vi
      .fn()
      .mockImplementation(async (req: { workspaces: string[] }) => ({
        workspaces: req.workspaces.map((cwd) => makeBatchSnapshot(cwd)),
      }));
    const getSingle = vi
      .fn()
      .mockImplementation(async (cwd: string) => makeBatchSnapshot(cwd));
    const client = makeClient(getSessionsLiveState, getSingle);

    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        batchEnabled: true,
        maxBatchWorkspaces: 100,
        workspaceCwds: cwds,
        groupWorkspaceCwds: [],
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    expect(getSessionsLiveState).toHaveBeenCalledTimes(1);
    expect(getSessionsLiveState.mock.calls[0]![0].workspaces).toHaveLength(100);
    const singleCallsAfterMount = getSingle.mock.calls.length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(getSessionsLiveState).toHaveBeenCalledTimes(2);
    expect(getSessionsLiveState.mock.calls[1]![0].workspaces).toHaveLength(100);
    expect(getSingle).toHaveBeenCalledTimes(singleCallsAfterMount + 1);
  });

  it('downgrades to 20-workspace chunks and retries immediately on HTTP 400 invalid_session_live_state_batch_request', async () => {
    const cwds = Array.from({ length: 23 }, (_, i) => `/work/ws-${i + 1}`);
    const getSessionsLiveState = vi
      .fn()
      .mockImplementation(async (req: { workspaces: string[] }) => {
        if (req.workspaces.length > 20) {
          throw new DaemonHttpError(
            400,
            { code: 'invalid_session_live_state_batch_request' },
            'Invalid session live-state batch request.',
          );
        }
        return {
          workspaces: req.workspaces.map((cwd) => makeBatchSnapshot(cwd)),
        };
      });
    const getSingle = vi
      .fn()
      .mockImplementation(async (cwd: string) => makeBatchSnapshot(cwd));
    const client = makeClient(getSessionsLiveState, getSingle);

    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        batchEnabled: true,
        maxBatchWorkspaces: 100,
        workspaceCwds: cwds,
        groupWorkspaceCwds: [],
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    // First call tried 23 -> 400 -> immediately retried as 20 + 3.
    expect(
      getSessionsLiveState.mock.calls.map(
        (c) => (c[0] as { workspaces: string[] }).workspaces.length,
      ),
    ).toEqual([23, 20, 3]);

    // Subsequent poll uses downgraded chunk size 20 directly without another 400.
    getSessionsLiveState.mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(
      getSessionsLiveState.mock.calls.map(
        (c) => (c[0] as { workspaces: string[] }).workspaces.length,
      ),
    ).toEqual([20, 3]);
  });

  it('routes every workspace to single GETs when capabilities advertise maxBatchWorkspaces=1', async () => {
    const cwds = ['/work/a', '/work/b', '/work/c'];
    const getSessionsLiveState = vi.fn();
    const getSingle = vi
      .fn()
      .mockImplementation(async (cwd: string) => makeBatchSnapshot(cwd));
    const client = makeClient(getSessionsLiveState, getSingle);

    function Probe() {
      useWorkspaceSessionLiveState(client, {
        enabled: true,
        batchEnabled: true,
        maxBatchWorkspaces: 1,
        workspaceCwds: cwds,
        groupWorkspaceCwds: [],
      });
      return null;
    }

    await act(async () => {
      root.render(<Probe />);
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });

    expect(getSessionsLiveState).not.toHaveBeenCalled();
    const callsAfterMount = getSingle.mock.calls.length;
    expect(callsAfterMount).toBeGreaterThanOrEqual(3);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(SESSION_LIVE_STATE_POLL_MS);
    });
    expect(getSessionsLiveState).not.toHaveBeenCalled();
    expect(getSingle.mock.calls.length).toBe(callsAfterMount + 3);
  });
});
