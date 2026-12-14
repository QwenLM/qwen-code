// @vitest-environment jsdom
import { StrictMode, act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { ManagedContextUsagePanel } from './ManagedContextUsagePanel';
import type {
  ManagedDiagnosticContextUsage,
  ManagedDiagnosticsProvider,
} from './managed-agent-provider';
import { diagnosticContext } from './managed-diagnostics.test-fixtures';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.useRealTimers();
});

function snapshot(
  patch: Partial<ManagedDiagnosticContextUsage> = {},
  contextPatch: Partial<
    NonNullable<ManagedDiagnosticContextUsage['context']>
  > = {},
): ManagedDiagnosticContextUsage {
  return {
    ...diagnosticContext,
    context: diagnosticContext.context
      ? { ...diagnosticContext.context, ...contextPatch }
      : null,
    ...patch,
  };
}

function richSnapshot(): ManagedDiagnosticContextUsage {
  return snapshot(
    {},
    {
      inputTokens: 60_000,
      cachedTokens: 12_000,
      contextWindowSize: 200_000,
      details: [
        { category: 'builtinTools', name: 'read_file', tokens: 20 },
        { category: 'memoryFiles', name: 'QWEN.md', tokens: 5 },
        { category: 'skills', name: 'review', tokens: 5 },
      ],
    },
  );
}

function stubProvider(
  impl: (
    sessionId: string,
    options: { clientId: string; signal?: AbortSignal },
  ) => Promise<ManagedDiagnosticContextUsage>,
) {
  const getContextUsage = vi.fn(impl);
  const provider = { getContextUsage } as unknown as ManagedDiagnosticsProvider;
  return { provider, getContextUsage };
}

function renderPanel(
  provider: ManagedDiagnosticsProvider,
  props: Partial<ComponentProps<typeof ManagedContextUsagePanel>> = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const rerender = (
    next: Partial<ComponentProps<typeof ManagedContextUsagePanel>> = {},
  ) => {
    act(() => {
      root.render(
        // StrictMode above the provider, matching the app shell, so the
        // mount replay actually exercises the in-flight dedupe.
        <StrictMode>
          <I18nProvider language="en">
            <ManagedContextUsagePanel
              provider={provider}
              sessionId="s1"
              clientId="client-1"
              {...props}
              {...next}
            />
          </I18nProvider>
        </StrictMode>,
      );
    });
  };
  rerender();
  return { container, rerender };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function button(container: HTMLElement, label: string) {
  return Array.from(container.querySelectorAll('button')).find(
    (element) =>
      element.getAttribute('aria-label') === label ||
      element.textContent === label,
  ) as HTMLButtonElement | undefined;
}

describe('ManagedContextUsagePanel', () => {
  it('renders the shared panel from the diagnostics snapshot with honesty notices', async () => {
    const { provider, getContextUsage } = stubProvider(async () =>
      richSnapshot(),
    );
    const { container } = renderPanel(provider);
    await flush();
    // StrictMode replays the mount; the in-flight dedupe must keep it to one
    // tenant-scoped read.
    expect(getContextUsage).toHaveBeenCalledTimes(1);
    expect(getContextUsage).toHaveBeenCalledWith('s1', {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
    expect(container.textContent).toContain('Context Usage');
    expect(container.textContent).toContain('30.0%');
    expect(container.textContent).toContain('read_file');
    expect(container.textContent).toContain('QWEN.md');
    expect(container.textContent).toContain('Categories are local estimates');
    expect(container.textContent).toContain('Observed');
    // Absent contract facts stay hidden, and no row opens a local file.
    expect(container.textContent).not.toContain('Autocompact buffer');
    expect(container.textContent).not.toContain('Free');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).not.toBeNull();
    for (const name of ['read_file', 'QWEN.md', 'review']) {
      const row = Array.from(container.querySelectorAll('button')).find(
        (element) => element.textContent === name,
      );
      expect(row).toBeUndefined();
    }
  });

  it('refresh re-reads the snapshot', async () => {
    const { provider, getContextUsage } = stubProvider(async () =>
      richSnapshot(),
    );
    const { container } = renderPanel(provider);
    await flush();
    const before = getContextUsage.mock.calls.length;
    await act(async () => {
      button(container, 'Refresh')!.click();
    });
    await flush();
    expect(getContextUsage.mock.calls.length).toBeGreaterThan(before);
  });

  it('shows loadError with a working retry after a failed read', async () => {
    let fail = true;
    const { provider } = stubProvider(async () => {
      if (fail) throw new Error('boom');
      return richSnapshot();
    });
    const { container } = renderPanel(provider);
    await flush();
    expect(container.textContent).toContain('Failed to load context usage');
    fail = false;
    await act(async () => {
      button(container, 'Retry')!.click();
    });
    await flush();
    expect(container.textContent).toContain('30.0%');
  });

  it('hides stale honesty notices after a hard read failure', async () => {
    let fail = false;
    const { provider } = stubProvider(async () => {
      if (fail) throw new Error('503');
      return richSnapshot();
    });
    const { container, rerender } = renderPanel(provider);
    await flush();
    expect(container.textContent).toContain('Categories are local estimates');
    expect(container.textContent).toContain('Observed');
    fail = true;
    rerender({ revision: 'r2' });
    await flush();
    expect(container.textContent).toContain('Failed to load context usage');
    expect(container.textContent).not.toContain(
      'Categories are local estimates',
    );
    expect(container.textContent).not.toContain('Observed');
  });

  it('fails closed on a foreign session identity', async () => {
    const { provider } = stubProvider(async () =>
      snapshot({ sessionId: 'other' }),
    );
    const { container } = renderPanel(provider);
    await flush();
    expect(container.textContent).toContain('Failed to load context usage');
    expect(container.textContent).not.toContain('model-a');
  });

  it('discards a loaded reading on session switch and drops late stale reads', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const resolvers: Array<(value: ManagedDiagnosticContextUsage) => void> = [];
    const { provider, getContextUsage } = stubProvider((sessionId, options) => {
      signals.push(options.signal);
      return new Promise<ManagedDiagnosticContextUsage>((resolve) => {
        resolvers.push(resolve);
      });
    });
    const { container, rerender } = renderPanel(provider);
    await flush();
    // Load a real s1 reading first, so the switch guards are exercised.
    resolvers[0]!(
      snapshot(
        { sessionId: 's1' },
        { inputTokens: 60_000, contextWindowSize: 200_000 },
      ),
    );
    await flush();
    expect(container.textContent).toContain('30.0%');
    // Start a second s1 read, then switch while it is still in flight.
    rerender({ revision: 'r2' });
    await flush();
    rerender({ sessionId: 's2' });
    await flush();
    expect(signals[1]?.aborted).toBe(true);
    expect(container.textContent).not.toContain('30.0%');
    // The late s1 read must not surface under s2.
    resolvers[1]!(snapshot({ sessionId: 's1' }, { inputTokens: 999_999 }));
    await flush();
    expect(container.textContent).not.toContain('exceeds limit');
    resolvers[2]!(
      snapshot(
        { sessionId: 's2' },
        { inputTokens: 10_000, contextWindowSize: 200_000, model: 'model-two' },
      ),
    );
    await flush();
    expect(container.textContent).toContain('model-two');
    expect(container.textContent).toContain('5.0%');
    expect(getContextUsage).toHaveBeenLastCalledWith('s2', {
      clientId: 'client-1',
      signal: expect.any(AbortSignal),
    });
  });

  it('re-reads when the workspace context revision changes', async () => {
    const { provider, getContextUsage } = stubProvider(async () =>
      richSnapshot(),
    );
    const { rerender } = renderPanel(provider, { revision: 'r1' });
    await flush();
    const before = getContextUsage.mock.calls.length;
    rerender({ revision: 'r2' });
    await flush();
    expect(getContextUsage.mock.calls.length).toBeGreaterThan(before);
  });

  it('gates compression on matching-session controls and re-reads after a managed result', async () => {
    const compress = vi.fn(async () => {});
    const operation: { result?: ContextCompressionControls['result'] } = {};
    const controls = (): ContextCompressionControls => ({
      canCompress: true,
      compressing: false,
      result: operation.result,
      compress,
    });
    const { provider, getContextUsage } = stubProvider(async () =>
      richSnapshot(),
    );
    const { container, rerender } = renderPanel(provider, {
      compression: controls(),
    });
    await flush();
    const compressButton = button(container, 'Compress context')!;
    expect(compressButton.disabled).toBe(false);
    await act(async () => {
      compressButton.click();
    });
    expect(compress).toHaveBeenCalledTimes(1);
    const before = getContextUsage.mock.calls.length;
    operation.result = { kind: 'compressed' };
    rerender({ compression: controls() });
    await flush();
    expect(getContextUsage.mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain('Compression completed');
  });

  it('never borrows compression authority from absent or foreign controls', async () => {
    const { provider } = stubProvider(async () => richSnapshot());
    const { container, rerender } = renderPanel(provider);
    await flush();
    expect(button(container, 'Compress context')!.disabled).toBe(true);
    // Unowned controls belong to this session: the container stamps ownership.
    rerender({
      compression: {
        canCompress: true,
        compressing: false,
        compress: vi.fn(async () => {}),
      },
    });
    await flush();
    expect(button(container, 'Compress context')!.disabled).toBe(false);
    // A foreign sessionId must reach the panel guard, not be overwritten.
    rerender({
      compression: {
        sessionId: 'other-session',
        canCompress: true,
        compressing: false,
        compress: vi.fn(async () => {}),
      },
    });
    await flush();
    expect(button(container, 'Compress context')!.disabled).toBe(true);
  });

  it.each([
    ['not_recorded', 'No observation has been saved yet'],
    ['unsupported', 'no supported diagnostic records'],
  ] as const)(
    'announces %s without fabricating a reading',
    async (availability, text) => {
      const { provider } = stubProvider(async () =>
        snapshot({ availability, context: null }),
      );
      const { container } = renderPanel(provider);
      await flush();
      expect(container.textContent).toContain(text);
      expect(container.textContent).toContain(
        'Context usage is unavailable for this session',
      );
      expect(container.textContent).not.toContain('0.0%');
    },
  );

  it('suppresses percentages and the meter when the window is unknown', async () => {
    const { provider } = stubProvider(async () =>
      snapshot({}, { inputTokens: 60_000, contextWindowSize: null }),
    );
    const { container } = renderPanel(provider);
    await flush();
    expect(container.textContent).toContain('60.0k');
    expect(container.textContent).not.toContain('%');
    expect(
      container.querySelector('[data-web-shell-context-meter]'),
    ).toBeNull();
    expect(container.textContent).not.toContain('Remaining');
  });

  it('announces stale, partial, coverageReasons (deduplicated), incomplete attribution, and truncated details', async () => {
    const { provider } = stubProvider(async () =>
      snapshot(
        {
          availability: 'partial',
          stale: true,
          coverageReasons: [
            'legacy_history',
            'unclosed_maintenance',
            'attribution_incomplete',
            'details_truncated',
          ],
        },
        { attributionComplete: false, detailsTruncated: true },
      ),
    );
    const { container } = renderPanel(provider);
    await flush();
    const text = container.textContent ?? '';
    expect(text).toContain('Some observations are unavailable or incomplete');
    expect(text).toContain('predates a context change');
    expect(text).toContain('Older history has no model observations.');
    expect(text).toContain('A prior compression did not finish.');
    // attribution_incomplete and details_truncated are deduplicated against the
    // context-level flags so each sentence appears exactly once.
    expect(text.match(/Some context could not be attributed/g)).toHaveLength(1);
    expect(text.match(/Some context details were omitted/g)).toHaveLength(1);
  });

  it('aborts an in-flight context usage read on unmount without breaking StrictMode dedupe', async () => {
    let capturedSignal: AbortSignal | undefined;
    const { provider, getContextUsage } = stubProvider(
      (_sessionId, options) => {
        capturedSignal = options?.signal;
        return new Promise<ManagedDiagnosticContextUsage>(() => {});
      },
    );
    renderPanel(provider);
    await flush();
    expect(getContextUsage).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal?.aborted).toBe(false);
    const entry = mounted.pop()!;
    act(() => entry.root.unmount());
    entry.container.remove();
    await flush();
    expect(capturedSignal?.aborted).toBe(true);
  });
});
