// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type {
  DaemonUsageDashboard,
  DaemonUsageDashboardProgress,
  DaemonUsageDashboardProgressResponse,
  DaemonUsageRange,
} from '@qwen-code/sdk/daemon';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const defaultDashboard = (): DaemonUsageDashboard => ({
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
});

const loadUsageDashboard = vi.fn(async () => defaultDashboard());
const loadUsageDashboardProgress = vi.fn<
  (opts?: {
    signal?: AbortSignal;
  }) => Promise<DaemonUsageDashboardProgressResponse>
>(async () => ({ active: false }));

let workspaceActions: {
  loadUsageDashboard: typeof loadUsageDashboard;
  loadUsageDashboardProgress?: typeof loadUsageDashboardProgress;
} = { loadUsageDashboard, loadUsageDashboardProgress };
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
  vi.useRealTimers();
  act(() => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  loadUsageDashboard.mockReset();
  loadUsageDashboard.mockImplementation(async () => defaultDashboard());
  loadUsageDashboardProgress.mockReset();
  loadUsageDashboardProgress.mockImplementation(async () => ({
    active: false,
  }));
  workspaceActions = { loadUsageDashboard, loadUsageDashboardProgress };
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

  it('skips progress polling for fast loads (< 300ms)', async () => {
    vi.useFakeTimers();
    function Harness() {
      useDaemonUsageDashboard({ range: 'today', autoLoad: true });
      return null;
    }
    container = document.createElement('div');
    root = createRoot(container);

    await act(async () => {
      root!.render(<Harness />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(loadUsageDashboardProgress).not.toHaveBeenCalled();
  });

  it('polls progress after 300ms delay and every 500ms while loading, then clears on settlement', async () => {
    vi.useFakeTimers();
    let resolveDash!: (d: DaemonUsageDashboard) => void;
    loadUsageDashboard.mockImplementation(
      () =>
        new Promise<DaemonUsageDashboard>((resolve) => {
          resolveDash = resolve;
        }),
    );
    loadUsageDashboardProgress
      .mockResolvedValueOnce({
        active: true,
        progress: {
          stage: 'scanning',
          scannedFiles: 10,
          totalFiles: 50,
          elapsedMs: 400,
        },
      })
      .mockResolvedValueOnce({
        active: true,
        progress: {
          stage: 'scanning',
          scannedFiles: 40,
          totalFiles: 50,
          elapsedMs: 900,
        },
      });

    let currentProgress: DaemonUsageDashboardProgress | undefined;
    function Harness() {
      const { progress } = useDaemonUsageDashboard({
        range: 'today',
        autoLoad: true,
      });
      currentProgress = progress;
      return null;
    }

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(loadUsageDashboardProgress).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(1);
    expect(currentProgress).toEqual({
      stage: 'scanning',
      scannedFiles: 10,
      totalFiles: 50,
      elapsedMs: 400,
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(2);
    expect(currentProgress).toEqual({
      stage: 'scanning',
      scannedFiles: 40,
      totalFiles: 50,
      elapsedMs: 900,
    });

    await act(async () => {
      resolveDash(defaultDashboard());
    });
    expect(currentProgress).toBeUndefined();

    // No further polling after settlement
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(2);
  });

  it('does not expose stale progress from the previous range during a range switch', async () => {
    vi.useFakeTimers();
    loadUsageDashboard.mockImplementation(
      () => new Promise<DaemonUsageDashboard>(() => {}),
    );
    loadUsageDashboardProgress
      .mockResolvedValueOnce({
        active: true,
        progress: {
          stage: 'scanning',
          scannedFiles: 10,
          totalFiles: 50,
          elapsedMs: 400,
        },
      })
      .mockResolvedValueOnce({
        active: true,
        progress: {
          stage: 'scanning',
          scannedFiles: 20,
          totalFiles: 60,
          elapsedMs: 700,
        },
      });

    const seen: Array<DaemonUsageDashboardProgress | undefined> = [];
    function Harness({ range }: { range: DaemonUsageRange }) {
      const { progress } = useDaemonUsageDashboard({ range, autoLoad: true });
      seen.push(progress);
      return null;
    }

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness range="today" />);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(seen.at(-1)).toEqual({
      stage: 'scanning',
      scannedFiles: 10,
      totalFiles: 50,
      elapsedMs: 400,
    });

    seen.length = 0;
    await act(async () => {
      root!.render(<Harness range="week" />);
    });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((progress) => progress === undefined)).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(2);
    expect(seen.at(-1)).toEqual({
      stage: 'scanning',
      scannedFiles: 20,
      totalFiles: 60,
      elapsedMs: 700,
    });
  });

  it('stops polling silently when an older daemon returns 404', async () => {
    vi.useFakeTimers();
    loadUsageDashboard.mockImplementation(
      () => new Promise<DaemonUsageDashboard>(() => {}),
    );
    loadUsageDashboardProgress.mockRejectedValue(
      Object.assign(new Error('Not found'), { status: 404 }),
    );

    function Harness() {
      useDaemonUsageDashboard({ range: 'today', autoLoad: true });
      return null;
    }

    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(loadUsageDashboardProgress).toHaveBeenCalledTimes(1);
  });
});
