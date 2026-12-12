// @vitest-environment jsdom
/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonClient, DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useClosedActivityAttention } from './use-closed-activity-attention';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const waitingSession: DaemonSessionSummary = {
  sessionId: 'collapsed-waiting',
  workspaceCwd: '/work/collapsed',
  isWaitingForPermission: true,
};

interface ProbeOptions {
  activityOpen?: boolean;
  liveStateEnabled: boolean;
  sourceFiltered?: boolean;
}

describe('useClosedActivityAttention', () => {
  let root: Root;
  let listSessions: ReturnType<typeof vi.fn>;
  let client: DaemonClient;
  let sessions: readonly DaemonSessionSummary[];

  beforeEach(() => {
    listSessions = vi.fn(async () => ({ sessions: [waitingSession] }));
    client = {
      workspaceByCwd: () => ({
        listWorkspaceSessionsPage: listSessions,
      }),
    } as unknown as DaemonClient;
    sessions = [];
    root = createRoot(document.body.appendChild(document.createElement('div')));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.replaceChildren();
  });

  function Probe({
    activityOpen = false,
    liveStateEnabled,
    sourceFiltered = false,
  }: ProbeOptions) {
    sessions = useClosedActivityAttention({
      client,
      workspaceCwds: ['/work/collapsed'],
      activityEnabled: true,
      activityOpen,
      liveStateEnabled,
      sourceFiltered,
      recencySortSupported: true,
    });
    return null;
  }

  it('keeps an unfiltered collapsed legacy workspace observable', async () => {
    await act(async () => {
      root.render(<Probe liveStateEnabled={false} />);
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toContain(waitingSession);
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(listSessions).toHaveBeenCalledWith(
      expect.objectContaining({ pageSize: 100 }),
    );
    expect(listSessions.mock.calls[0]?.[0]).not.toHaveProperty('sourceType');

    await act(async () => {
      root.render(<Probe liveStateEnabled={false} />);
      await Promise.resolve();
    });
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it('closes the source-filter blind spot on live-state daemons', async () => {
    await act(async () => {
      root.render(
        <Probe liveStateEnabled sourceFiltered activityOpen={false} />,
      );
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(sessions).toContain(waitingSession);
    expect(listSessions).toHaveBeenCalledTimes(1);
  });

  it('subscribes nothing when live state covers an unfiltered closed sidebar', async () => {
    await act(async () => {
      root.render(<Probe liveStateEnabled />);
      await Promise.resolve();
    });
    expect(sessions).toEqual([]);
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('unloads the compatibility source when Activity opens', async () => {
    await act(async () => {
      root.render(<Probe liveStateEnabled={false} activityOpen />);
      await Promise.resolve();
    });
    expect(listSessions).not.toHaveBeenCalled();
  });
});
