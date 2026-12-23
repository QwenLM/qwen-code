// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { LiveMonitorCard } from '../monitor/live-monitor-model';
import type { SessionCard } from './overview-model';
import {
  useOverviewMonitorActions,
  type OverviewMonitorActionsOptions,
} from './use-overview-monitor-actions';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function makeSessionCard(overrides: Partial<SessionCard> = {}): SessionCard {
  return {
    sessionId: 's-1',
    label: 'Task',
    status: 'running',
    isCurrent: false,
    workspaceCwd: '/ws-primary',
    hasActivePrompt: true,
    hasRunningBackgroundTasks: false,
    pendingPromptCount: 0,
    isLive: false,
    hasPrNeedsAction: false,
    hasPrMergedPendingCleanup: false,
    ...overrides,
  };
}

function makeMonitorCard(
  overrides: Partial<LiveMonitorCard> = {},
): LiveMonitorCard {
  return {
    sessionId: 's-1',
    workspaceCwd: '/ws-primary',
    workspaceLabel: 'Primary',
    isStandalone: false,
    label: 'Task',
    status: 'running',
    activityMs: 0,
    queuedCount: 0,
    pendingInteractionCount: 0,
    hasBackgroundTasks: false,
    childCount: 0,
    isCurrent: false,
    canCancel: true,
    ...overrides,
  };
}

async function renderActions(
  options: Partial<OverviewMonitorActionsOptions> = {},
) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  let latest!: ReturnType<typeof useOverviewMonitorActions>;
  function Harness() {
    latest = useOverviewMonitorActions({
      cards: [makeSessionCard()],
      openSession: vi.fn(),
      onOpenSession: vi.fn(),
      canCancelCard: () => true,
      isCurrentCard: () => false,
      client: { cancel: vi.fn(async () => {}) },
      reloadData: vi.fn(async () => {}),
      actionUnavailableMessage: 'Action unavailable',
      ...options,
    });
    return null;
  }
  await act(async () => {
    root!.render(<Harness />);
    await Promise.resolve();
  });
  return () => latest;
}

describe('useOverviewMonitorActions', () => {
  it('refuses a stale stop when canCancelCard rejects the card after render', async () => {
    const cancel = vi.fn(async () => {});
    const reloadData = vi.fn(async () => {});
    const current = await renderActions({
      canCancelCard: () => true,
      client: { cancel },
      reloadData,
    });
    // Re-render with the card now guarded (for example, it became a live
    // voice session or an ambiguous prompt between render and click).
    const guarded = await renderActions({
      canCancelCard: () => false,
      client: { cancel },
      reloadData,
    });
    await expect(guarded().stopMonitorCard(makeMonitorCard())).rejects.toThrow(
      'Action unavailable',
    );
    expect(cancel).not.toHaveBeenCalled();
    expect(reloadData).not.toHaveBeenCalled();
    expect(current().canStopMonitorCard(makeMonitorCard())).toBe(true);
  });

  it('refuses stop for an unmatched card or when no cancel executor exists', async () => {
    const cancel = vi.fn(async () => {});
    const reloadData = vi.fn(async () => {});
    const getActions = await renderActions({ client: { cancel }, reloadData });
    await expect(
      getActions().stopMonitorCard(
        makeMonitorCard({ workspaceCwd: '/ws-other' }),
      ),
    ).rejects.toThrow('Action unavailable');

    const getNoExecutor = await renderActions({
      cards: [makeSessionCard()],
      client: undefined,
      cancelCurrentSession: undefined,
      reloadData,
    });
    await expect(
      getNoExecutor().stopMonitorCard(makeMonitorCard()),
    ).rejects.toThrow('Action unavailable');
    expect(cancel).not.toHaveBeenCalled();
    expect(reloadData).not.toHaveBeenCalled();
  });

  it('refreshes the workspace catalog for workspace cards using the fallback cwd, and skips it for standalone cards', async () => {
    const cancel = vi.fn(async () => {});
    const reloadData = vi.fn(async () => {});
    const refreshWorkspace = vi.fn();
    const getWorkspace = await renderActions({
      cards: [makeSessionCard({ workspaceCwd: '' })],
      client: { cancel },
      refreshWorkspace,
      fallbackWorkspaceCwd: '/ws-primary',
      reloadData,
    });
    await getWorkspace().stopMonitorCard(makeMonitorCard({ workspaceCwd: '' }));
    expect(refreshWorkspace).toHaveBeenCalledWith('/ws-primary');
    expect(cancel).toHaveBeenCalledWith('s-1', undefined, {
      cancelReason: 'user',
    });
    expect(reloadData).toHaveBeenCalledTimes(1);

    refreshWorkspace.mockClear();
    cancel.mockClear();
    reloadData.mockClear();
    const getStandalone = await renderActions({
      cards: [
        makeSessionCard({
          sourceType: 'standalone',
          workspaceCwd: '/internal/standalone',
        }),
      ],
      client: { cancel },
      refreshWorkspace,
      fallbackWorkspaceCwd: '/ws-primary',
      reloadData,
    });
    await getStandalone().stopMonitorCard(
      makeMonitorCard({
        isStandalone: true,
        workspaceCwd: '',
        workspaceLabel: 'Standalone',
      }),
    );
    expect(refreshWorkspace).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledWith('s-1', undefined, {
      cancelReason: 'user',
    });
    expect(reloadData).toHaveBeenCalledTimes(1);
  });
});
