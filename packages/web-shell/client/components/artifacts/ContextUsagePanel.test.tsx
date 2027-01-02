// @vitest-environment jsdom
import { StrictMode, act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DaemonSessionActions,
  DaemonSessionContextUsageStatus,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../../i18n';
import { ContextUsagePanel } from './ContextUsagePanel';

type ContextUsageControls = NonNullable<
  ComponentProps<typeof ContextUsagePanel>['controls']
>;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

function fixture(sessionId = 's-1'): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'context-model',
      totalTokens: 60,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 5,
        memoryFiles: 5,
        skills: 10,
        messages: 20,
        freeSpace: 30,
        autocompactBuffer: 10,
      },
      builtinTools: [{ name: 'read_file', tokens: 10 }],
      mcpTools: [{ name: 'mcp_search', tokens: 5 }],
      memoryFiles: [{ path: '/workspace/QWEN.md', tokens: 5 }],
      skills: [{ name: 'review', tokens: 5, loaded: true, bodyTokens: 5 }],
      showDetails: true,
      isEstimated: true,
    },
  };
}

function deferred() {
  let resolve!: (value: DaemonSessionContextUsageStatus) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<DaemonSessionContextUsageStatus>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderPanel(
  getContextUsage?: ReturnType<typeof vi.fn>,
  controls?: ContextUsageControls,
  extraProps: Partial<ComponentProps<typeof ContextUsagePanel>> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const actions = getContextUsage
    ? ({ getContextUsage } as unknown as DaemonSessionActions)
    : undefined;
  const rerender = (
    sessionActions = actions,
    sessionId = 's-1',
    nextControls = controls,
    nextExtraProps = extraProps,
  ) => {
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={sessionActions}
            sessionId={sessionId}
            controls={nextControls}
            {...nextExtraProps}
          />
        </I18nProvider>,
      ),
    );
  };
  rerender();
  return { container, rerender, root };
}

function refresh(container: HTMLElement) {
  return container.querySelector<HTMLButtonElement>('button[aria-label]')!;
}

describe('ContextUsagePanel', () => {
  it('never borrows mutation authority from a read-only or foreign tab', async () => {
    const compress = vi.fn();
    for (const controls of [
      undefined,
      {
        sessionId: 'foreign',
        canCompress: true,
        compressing: false,
        compress,
        getContextUsage: vi.fn(),
      },
    ]) {
      const { container } = renderPanel(
        vi.fn().mockResolvedValue(fixture()),
        controls,
      );
      await act(async () => {});
      const button = Array.from(container.querySelectorAll('button')).find(
        (node) => node.textContent === 'Compress context',
      )!;
      expect(button.disabled).toBe(true);
      expect(button.parentElement?.title).toContain(
        'Requires an idle, connected session with permission to compress context.',
      );
      act(() => button.click());
    }
    expect(compress).not.toHaveBeenCalled();
  });

  it('uses explicit live controls and shows completion with the new reading', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const firstRead = deferred();
    const get = vi.fn().mockReturnValue(firstRead.promise);
    const controls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress,
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    const button = Array.from(container.querySelectorAll('button')).find(
      (node) => node.textContent === 'Compress context',
    )!;
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.title).toBe('Loading...');
    await act(async () => firstRead.resolve(fixture()));
    expect(get).toHaveBeenCalledWith({ detail: true, silent: true });
    expect(button.disabled).toBe(false);
    expect(button.parentElement?.title).toBe('');
    await act(async () => button.click());
    expect(compress).toHaveBeenCalledTimes(1);
    rerender(undefined, 's-1', {
      ...controls,
      canCompress: false,
      compressing: true,
    });
    expect(button.disabled).toBe(true);
    expect(refresh(container).disabled).toBe(true);
    expect(button.parentElement?.title).toBe('');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context…',
    );
    const updated = fixture();
    updated.usage.totalTokens = 30;
    updated.usage.breakdown.freeSpace = 60;
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'completed', usage: updated },
    });
    expect(container.textContent).toContain(
      'Compression completed. Context usage refreshed.',
    );
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '30.0%',
    );
    expect(container.querySelector('svg[aria-label="60 → 30"]')).not.toBeNull();
  });

  it('displays an unwitnessed completion without dating it as a new sample', async () => {
    const get = vi.fn().mockResolvedValue(fixture());
    const { container, rerender } = renderPanel(get);
    await act(async () => {});
    expect(container.querySelector('time')).not.toBeNull();
    const updated = fixture();
    updated.usage.totalTokens = 30;
    rerender(undefined, 's-1', {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
      result: { kind: 'completed', usage: updated },
    });
    expect(container.textContent).toContain('30.0%');
    expect(container.querySelector('time')).toBeNull();
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('timestamps successful reads and plots only changed totals', async () => {
    vi.useFakeTimers();
    const next = fixture();
    next.usage.totalTokens = 75;
    const get = vi
      .fn()
      .mockResolvedValueOnce(fixture())
      .mockResolvedValueOnce(fixture())
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(next);
    const { container } = renderPanel(get);
    await act(async () => {});
    const timestamp = () => container.querySelector('time')?.dateTime;
    expect(timestamp()).toBe(new Date().toISOString());
    vi.advanceTimersByTime(1000);
    await act(async () => refresh(container).click());
    const last = new Date().toISOString();
    expect(timestamp()).toBe(last);
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    vi.advanceTimersByTime(1000);
    await act(async () => refresh(container).click());
    expect(timestamp()).toBe(last);
    await act(async () => refresh(container).click());
    expect(container.textContent).toContain('Last 2 readings');
    expect(
      container.querySelector('svg[aria-label="60 → 75"] polyline'),
    ).not.toBeNull();
    expect(get).toHaveBeenCalledTimes(4);
  });

  it('offers a read-only retry after compression succeeded but its reading failed', async () => {
    const compress = vi.fn();
    const get = vi.fn().mockResolvedValue(fixture());
    const controls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress,
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'refreshFailed' },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Compression completed, but usage could not be refreshed.',
    );
    await act(async () => refresh(container).click());
    expect(compress).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('retries through the live owner when a restored tab has a read-only adapter', async () => {
    const restoredRead = vi.fn().mockResolvedValue(fixture());
    const ownerRead = vi.fn().mockResolvedValue(fixture());
    const { container } = renderPanel(restoredRead, {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: ownerRead,
      result: { kind: 'refreshFailed' },
    });
    await act(async () => {});
    await act(async () => refresh(container).click());
    expect(ownerRead).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(restoredRead).not.toHaveBeenCalled();
  });

  it('does not reannounce a previous result when the panel remounts', async () => {
    const get = vi.fn().mockResolvedValue(fixture());
    const { container } = renderPanel(get, {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
      result: { kind: 'failed' },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () => {});
    expect(get).toHaveBeenCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    await act(async () => refresh(container).click());
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '60.0%',
    );
  });

  it.each(['cancelled', 'interrupted'] as const)(
    'acknowledges %s and reconciles usage when refreshed',
    async (outcome) => {
      const get = vi.fn().mockResolvedValue(fixture());
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
      };
      const { container, rerender } = renderPanel(get, controls);
      await act(async () => {});
      rerender(undefined, 's-1', {
        ...controls,
        result: { kind: outcome },
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        outcome === 'cancelled'
          ? 'Cancellation requested. Refresh to check current usage.'
          : 'Connection changed during compression. Refresh to check current usage.',
      );
      expect(get).toHaveBeenCalledTimes(1);
      const updated = fixture();
      updated.usage.totalTokens = 30;
      updated.usage.breakdown.freeSpace = 60;
      get.mockResolvedValueOnce(updated);
      await act(async () => refresh(container).click());
      expect(get).toHaveBeenLastCalledWith({
        detail: true,
        silent: true,
        syncCounters: true,
      });
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('30.0%');
      expect(controls.compress).not.toHaveBeenCalled();
    },
  );

  it.each(['resolve', 'reject'] as const)(
    'keeps the completed compression reading when an older panel read %ss',
    async (settlement) => {
      const request = deferred();
      const get = vi.fn().mockReturnValue(request.promise);
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: false,
        compressing: true,
        compress: vi.fn(),
        getContextUsage: get,
      };
      const { container, rerender } = renderPanel(get, controls);
      const updated = fixture();
      updated.usage.totalTokens = 30;
      updated.usage.breakdown.freeSpace = 60;
      rerender(undefined, 's-1', {
        ...controls,
        canCompress: true,
        compressing: false,
        result: { kind: 'completed', usage: updated },
      });
      await act(async () => {
        if (settlement === 'resolve') request.resolve(fixture());
        else request.reject(new Error('older read failed'));
      });
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('30.0%');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(refresh(container).disabled).toBe(false);
    },
  );

  it.each(['s-1', 'foreign'])(
    'keeps only the matching completed reading when a mount read fails: %s',
    async (ownerId) => {
      const get = vi.fn().mockRejectedValue(new TypeError('fetch failed'));
      const updated = fixture(ownerId);
      updated.usage.totalTokens = 30;
      const { container } = renderPanel(get, {
        sessionId: ownerId,
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
        result: { kind: 'completed', usage: updated },
      });
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe(ownerId === 's-1' ? '30.0%' : undefined);
      expect(container.querySelector('time')).toBeNull();
      expect(
        container.textContent?.includes('Context usage is unavailable'),
      ).toBe(ownerId !== 's-1');
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(get).toHaveBeenCalledWith({
        detail: true,
        silent: true,
        ...(ownerId === 's-1' ? { syncCounters: true } : {}),
      });
    },
  );

  it.each(['remount', 'reader', 'session'] as const)(
    'labels a previous reading after a failed %s read and recovers on Refresh',
    async (transition) => {
      const current = fixture();
      current.usage.totalTokens = 90;
      current.usage.breakdown.messages = 50;
      current.usage.breakdown.freeSpace = 0;
      const get = vi.fn().mockResolvedValue(current);
      const controls: ContextUsageControls = {
        sessionId: 's-1',
        canCompress: true,
        compressing: false,
        compress: vi.fn(),
        getContextUsage: get,
        result: { kind: 'completed', usage: fixture() },
      };
      const { container, root, rerender } = renderPanel(get, controls);
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('90.0%');
      const replacement = vi
        .fn()
        .mockRejectedValue(new TypeError('fetch failed'));
      const sessionId = transition === 'session' ? 's-2' : 's-1';
      if (transition === 'remount') act(() => root.render(null));
      rerender(undefined, sessionId, {
        ...controls,
        sessionId,
        getContextUsage: replacement,
        result: transition === 'session' ? undefined : controls.result,
      });
      await act(async () => {});
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe(
        transition === 'session'
          ? undefined
          : transition === 'reader'
            ? '90.0%'
            : '60.0%',
      );
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        transition === 'session'
          ? undefined
          : 'Could not refresh. Showing a previous reading.',
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(container.textContent).not.toContain('Compression completed.');
      replacement.mockResolvedValue({ ...current, sessionId });
      await act(async () => refresh(container).click());
      expect(
        container.querySelector('[class*="percentage"]')?.textContent,
      ).toBe('90.0%');
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(controls.compress).not.toHaveBeenCalled();
    },
  );

  it('does not claim a delayed retained completion was refreshed after a read failure', async () => {
    const get = vi.fn().mockResolvedValue(fixture());
    const { container, rerender } = renderPanel(get);
    await act(async () => {});
    rerender(undefined, 's-1', {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
      result: { kind: 'completed', usage: fixture() },
    });
    await act(async () => {});
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Could not refresh. Showing a previous reading.',
    );
    expect(container.textContent).not.toContain('Compression completed.');
  });

  it('blocks error retry during compression and clears the error on completion', async () => {
    const get = vi.fn().mockRejectedValue(new Error('hard read failure'));
    const controls: ContextUsageControls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    expect(retry).not.toBeNull();
    rerender(undefined, 's-1', {
      ...controls,
      compressing: true,
      canCompress: false,
    });
    expect(retry.disabled).toBe(true);
    act(() => retry.click());
    expect(get).toHaveBeenCalledTimes(1);
    const updated = fixture();
    updated.usage.totalTokens = 30;
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'completed', usage: updated },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '30.0%',
    );
  });

  it('dismisses a failed refresh banner when error retry loads the current reading', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('hard read failure'))
      .mockResolvedValue(fixture());
    const controls: ContextUsageControls = {
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      compress: vi.fn(),
      getContextUsage: get,
    };
    const { container, rerender } = renderPanel(get, controls);
    await act(async () => {});
    rerender(undefined, 's-1', {
      ...controls,
      result: { kind: 'refreshFailed' },
    });
    expect(container.textContent).toContain(
      'Compression completed, but usage could not be refreshed.',
    );
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    await act(async () => retry.click());
    expect(get).toHaveBeenLastCalledWith({
      detail: true,
      silent: true,
      syncCounters: true,
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.querySelector('[class*="percentage"]')?.textContent).toBe(
      '60.0%',
    );
  });

  it('reuses the in-flight request across a StrictMode-replayed mount', async () => {
    const request = deferred();
    const get = vi.fn().mockReturnValue(request.promise);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <StrictMode>
          <I18nProvider language="en">
            <ContextUsagePanel
              sessionActions={
                { getContextUsage: get } as unknown as DaemonSessionActions
              }
              sessionId="s-1"
            />
          </I18nProvider>
        </StrictMode>,
      ),
    );
    expect(get).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
  });

  it('loads detailed data once and refreshes manually without overlapping requests', async () => {
    vi.useFakeTimers();
    const initial = deferred();
    const next = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(next.promise);
    const { container } = renderPanel(get);
    expect(container.textContent).toContain('Loading');
    expect(refresh(container).disabled).toBe(true);
    act(() => refresh(container).click());
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ detail: true, silent: true });
    await act(async () => initial.resolve(fixture()));
    for (const text of [
      'context-model',
      'read_file',
      'mcp_search',
      '/workspace/QWEN.md',
      'review',
      'Messages',
      'Token usage is estimated until provider usage is received.',
    ]) {
      expect(container.textContent).toContain(text);
    }
    expect(container.querySelector('[class*="compact"]')).not.toBeNull();
    act(() => vi.advanceTimersByTime(60_000));
    expect(get).toHaveBeenCalledTimes(1);
    act(() => {
      refresh(container).click();
      refresh(container).click();
    });
    expect(get).toHaveBeenCalledTimes(2);
    const updated = fixture();
    updated.usage.modelName = 'updated-model';
    await act(async () => next.resolve(updated));
    expect(container.textContent).toContain('updated-model');
  });

  it('shows a localized error and supports retry', async () => {
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error('private transport detail'))
      .mockResolvedValueOnce(fixture());
    const { container } = renderPanel(get);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).toContain('Failed to load context usage.');
    expect(container.textContent).not.toContain('private transport detail');
    const retry = container.querySelector<HTMLButtonElement>(
      '[role="alert"] button',
    )!;
    await act(async () => retry.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('context-model');
  });

  it.each([
    'Daemon session is not connected',
    'fetch failed',
    'DaemonTransportClosedError',
  ])('suppresses the alert for transient failures: %s', async (message) => {
    const transient =
      message === 'DaemonTransportClosedError'
        ? Object.assign(new Error('transport closed'), {
            name: 'DaemonTransportClosedError',
          })
        : new TypeError(message);
    const get = vi
      .fn()
      .mockRejectedValueOnce(transient)
      .mockResolvedValueOnce(fixture());
    const { container } = renderPanel(get);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain(
      'Context usage is unavailable for this session.',
    );
    const retry = refresh(container);
    expect(retry.disabled).toBe(false);
    await act(async () => retry.click());
    expect(get).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('context-model');
  });

  it('keeps the last good reading while a refresh is in flight', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
    act(() => refresh(container).click());
    await act(async () => {});
    expect(container.textContent).toContain('context-model');
    expect(container.querySelector('[role="status"]')).toBeNull();
    // aria-busy is the only DOM evidence of a background refetch.
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    await act(async () => second.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
  });

  it('clears a retained reading when a refresh resolves unusable', async () => {
    for (const mutate of [
      (snapshot: ReturnType<typeof fixture>) => {
        snapshot.usage.contextWindowSize = 0;
      },
      (snapshot: ReturnType<typeof fixture>) => {
        snapshot.sessionId = 'other-session';
      },
    ]) {
      const initial = deferred();
      const second = deferred();
      const get = vi
        .fn()
        .mockReturnValueOnce(initial.promise)
        .mockReturnValueOnce(second.promise);
      const { container } = renderPanel(get);
      await act(async () => initial.resolve(fixture()));
      expect(container.textContent).toContain('context-model');
      act(() => refresh(container).click());
      const invalid = fixture();
      mutate(invalid);
      await act(async () => second.resolve(invalid));
      expect(container.textContent).not.toContain('context-model');
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session.',
      );
    }
  });

  it('keeps the last good reading when a refresh fails transiently', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    act(() => refresh(container).click());
    await act(async () =>
      second.reject(new Error('Daemon session is not connected')),
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain('context-model');
  });

  it('renders full detail names', async () => {
    const snapshot = fixture();
    snapshot.usage.showDetails = true;
    const longName = 'mcp__github__create_repository_issue';
    snapshot.usage.builtinTools = [{ name: longName, tokens: 10 }];
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(longName);
    expect(container.textContent).not.toContain('…');
  });

  it('replaces the retained reading with the alert when a refresh really fails', async () => {
    const initial = deferred();
    const second = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(second.promise);
    const { container } = renderPanel(get);
    await act(async () => initial.resolve(fixture()));
    expect(container.textContent).toContain('context-model');
    act(() => refresh(container).click());
    await act(async () => second.reject(new Error('boom')));
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(container.textContent).not.toContain('context-model');
  });

  it('does not load without actions', () => {
    const { container } = renderPanel();
    expect(refresh(container).disabled).toBe(true);
    expect(container.querySelector('[aria-busy="false"]')).not.toBeNull();
    expect(container.querySelector('[role="status"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain(
      'Context usage is unavailable for this session.',
    );
  });

  it.each(['mismatch', 'zero window'])(
    'does not display unavailable data: %s',
    async (reason) => {
      const snapshot = fixture(reason === 'mismatch' ? 'other-session' : 's-1');
      if (reason === 'zero window') snapshot.usage.contextWindowSize = 0;
      const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
      await act(async () => {});
      expect(container.textContent).not.toContain('context-model');
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session.',
      );
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(refresh(container).disabled).toBe(false);
    },
  );

  it('explains unavailable usage without assuming no API responses', async () => {
    const snapshot = fixture();
    snapshot.usage.totalTokens = 0;
    snapshot.usage.breakdown.messages = 0;
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(
      'Current context usage is unavailable.',
    );
    expect(container.textContent).toContain('Estimated base overhead');
  });

  it('captions an estimated history as including the conversation (#12235)', async () => {
    // After /model, /restore or a resume the provider total is 0 while the
    // history is intact, so the rows include the conversation.
    const snapshot = fixture();
    snapshot.usage.totalTokens = 0;
    const { container } = renderPanel(vi.fn().mockResolvedValue(snapshot));
    await act(async () => {});
    expect(container.textContent).toContain(
      'The estimates below include the conversation.',
    );
    expect(container.textContent).toContain(
      'Estimated usage, including the conversation',
    );
    expect(container.textContent).not.toContain('Estimated base overhead');
  });

  it.each(['session', 'actions'])(
    'ignores stale responses after %s changes',
    async (change) => {
      const old = deferred();
      const current = deferred();
      const get = vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(current.promise);
      const { container, rerender } = renderPanel(get);
      if (change === 'session') rerender(undefined, 's-2');
      else
        rerender({
          getContextUsage: vi.fn().mockReturnValue(current.promise),
        } as unknown as DaemonSessionActions);
      await act(async () =>
        current.resolve(fixture(change === 'session' ? 's-2' : 's-1')),
      );
      const stale = fixture();
      stale.usage.modelName = 'stale-model';
      await act(async () => old.resolve(stale));
      expect(container.textContent).toContain('context-model');
      expect(container.textContent).not.toContain('stale-model');
    },
  );

  it('ignores stale failures while a new owner is loading', async () => {
    const old = deferred();
    const current = deferred();
    const get = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    const { container, rerender } = renderPanel(get);
    rerender(undefined, 's-2');
    await act(async () => old.reject(new Error('old owner failed')));
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(refresh(container).disabled).toBe(true);
    await act(async () => current.resolve(fixture('s-2')));
    expect(container.textContent).toContain('context-model');
  });

  // Smoke check only: React no-ops setState after unmount, so the stale-state
  // guard's unmount half is pinned by the ownership-change cases above.
  it.each(['resolve', 'reject'] as const)(
    'does not throw when a request %ss after unmount',
    async (outcome) => {
      const request = deferred();
      const { root, container } = renderPanel(
        vi.fn().mockReturnValue(request.promise),
      );
      act(() => root.unmount());
      mounted.splice(0);
      await act(async () => {
        if (outcome === 'resolve') request.resolve(fixture());
        else request.reject(new Error('late failure'));
      });
      expect(container.textContent).toBe('');
      container.remove();
    },
  );

  it('opens instruction files through the admission root, not a relocated live cwd', async () => {
    const status = fixture();
    // A worktree session: the live cwd moved under the registered root.
    status.workspaceCwd = '/repo/.qwen/worktrees/task';
    status.workspaceRoot = '/repo';
    status.usage.breakdown.instructionFiles = 5;
    status.usage.instructionFiles = [
      {
        path: 'AGENTS.md',
        tokens: 5,
        absolutePath: '/repo/.qwen/worktrees/task/AGENTS.md',
      },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={
              {
                getContextUsage: vi.fn().mockResolvedValue(status),
              } as unknown as DaemonSessionActions
            }
            sessionId="s-1"
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {});

    expect(container.querySelector('details')?.open).toBe(true);
    const instruction = Array.from(container.querySelectorAll('summary')).find(
      (node) => node.textContent?.includes('Instruction files'),
    )!;
    await act(async () => instruction.click());
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    )!;
    await act(async () => button.click());

    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    // The owner must be resolved from the admission root, not the worktree cwd.
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
      '/repo',
    );
  });

  it('falls back to the live cwd when the daemon predates workspaceRoot', async () => {
    // The fixture sets only workspaceCwd; older daemons send no workspaceRoot.
    const status = fixture();
    status.usage.breakdown.instructionFiles = 5;
    status.usage.instructionFiles = [
      { path: 'AGENTS.md', tokens: 5, absolutePath: '/workspace/AGENTS.md' },
    ];
    const onOpenMemoryFile = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    act(() =>
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel
            sessionActions={
              {
                getContextUsage: vi.fn().mockResolvedValue(status),
              } as unknown as DaemonSessionActions
            }
            sessionId="s-1"
            onOpenMemoryFile={onOpenMemoryFile}
          />
        </I18nProvider>,
      ),
    );
    await act(async () => {});

    expect(container.querySelector('details')?.open).toBe(true);
    const instruction = Array.from(container.querySelectorAll('summary')).find(
      (node) => node.textContent?.includes('Instruction files'),
    )!;
    await act(async () => instruction.click());
    const button = container.querySelector<HTMLButtonElement>(
      'button[title="AGENTS.md"]',
    )!;
    await act(async () => button.click());

    expect(onOpenMemoryFile).toHaveBeenCalledTimes(1);
    expect(status.workspaceRoot).toBeUndefined();
    expect(onOpenMemoryFile).toHaveBeenCalledWith(
      status.usage.instructionFiles![0],
      '/workspace',
    );
  });

  it('gates Inspect on a matching session in daemon mode and never in neutral source mode', async () => {
    const onInspectContextItem = vi.fn();
    const hasInspect = (container: HTMLElement) =>
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent === 'Inspect',
      );

    const matching = renderPanel(
      vi.fn().mockResolvedValue(fixture('s-1')),
      undefined,
      { onInspectContextItem },
    );
    await act(async () => {});
    expect(hasInspect(matching.container)).toBe(true);

    const foreign = renderPanel(
      vi.fn().mockResolvedValue(fixture('s-2')),
      undefined,
      { onInspectContextItem },
    );
    await act(async () => {});
    expect(hasInspect(foreign.container)).toBe(false);

    const source = {
      read: async () => ({ sessionId: 's-1', usage: fixture('s-1').usage }),
    };
    const neutral = renderPanel(undefined, undefined, {
      onInspectContextItem,
      source,
    });
    await act(async () => {});
    expect(hasInspect(neutral.container)).toBe(false);
  });
});
