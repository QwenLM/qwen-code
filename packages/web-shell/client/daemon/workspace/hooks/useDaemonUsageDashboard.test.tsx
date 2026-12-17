// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonUsageRange } from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const loadUsageDashboard = vi.fn(async () => ({
  generatedAt: '2026-12-14T00:00:00.000Z',
  range: 'today' as const,
  summary: {
    totalTokens: 100,
    inputTokens: 90,
    outputTokens: 10,
    cachedTokens: 0,
    thoughtsTokens: 0,
    requests: 1,
    sessions: 1,
    toolCalls: 0,
    linesAdded: 0,
    linesRemoved: 0,
    cacheReadRate: 0,
  },
  models: [],
  skills: [],
  daily: [],
  heatmap: {},
  heatmapDays: 365,
}));

const workspaceActions = { loadUsageDashboard };
const availabilityController = {
  getSnapshot: () => 'available' as const,
};

vi.mock('../DaemonWorkspaceProvider.js', () => ({
  useDaemonWorkspaceActions: () => workspaceActions,
}));

vi.mock('../../availability-context.js', () => ({
  useDaemonAvailability: () => 'available',
  useDaemonAvailabilityController: () => availabilityController,
}));

const { useDaemonUsageDashboard } = await import(
  './useDaemonUsageDashboard.js'
);

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  loadUsageDashboard.mockClear();
});

describe('useDaemonUsageDashboard', () => {
  it('loads a new date even when the range stays today', async () => {
    function Harness({ date }: { date: string }) {
      useDaemonUsageDashboard({ range: 'today', date, autoLoad: true });
      return null;
    }
    container = document.createElement('div');
    root = createRoot(container);
    for (const date of ['2026-03-01', '2026-03-02']) {
      await act(async () => root!.render(<Harness date={date} />));
      expect(loadUsageDashboard).toHaveBeenLastCalledWith({
        range: 'today',
        date,
      });
    }
  });

  it('forces refresh on reload() and reloadWithOutcome(), honors { refresh: false }, and omits refresh on autoLoad/range switches', async () => {
    let currentReload:
      | ((opts?: { refresh?: boolean }) => Promise<unknown>)
      | undefined;
    let currentReloadWithOutcome:
      | ((opts?: { refresh?: boolean }) => Promise<unknown>)
      | undefined;
    function Harness({ range }: { range: DaemonUsageRange }) {
      const { reload, reloadWithOutcome } = useDaemonUsageDashboard({
        range,
        heatmapDays: 365,
        autoLoad: true,
      });
      currentReload = reload;
      currentReloadWithOutcome = reloadWithOutcome;
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness range="today" />);
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(1);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'today',
      heatmapDays: 365,
    });

    await act(async () => {
      await currentReload!();
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(2);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'today',
      heatmapDays: 365,
      refresh: true,
    });

    await act(async () => {
      await currentReload!({ refresh: false });
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(3);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'today',
      heatmapDays: 365,
    });

    await act(async () => {
      await currentReloadWithOutcome!();
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(4);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'today',
      heatmapDays: 365,
      refresh: true,
    });

    // A range switch immediately after a FORCED reload must not inherit
    // refresh: true (pins the one-shot ref reset).
    await act(async () => {
      root!.render(<Harness range="week" />);
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(5);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'week',
      heatmapDays: 365,
    });

    await act(async () => {
      await currentReloadWithOutcome!({ refresh: false });
    });
    expect(loadUsageDashboard).toHaveBeenCalledTimes(6);
    expect(loadUsageDashboard).toHaveBeenLastCalledWith({
      range: 'week',
      heatmapDays: 365,
    });
  });
});
