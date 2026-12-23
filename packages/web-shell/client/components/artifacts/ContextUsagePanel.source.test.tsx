// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';
import { ContextUsagePanel } from './ContextUsagePanel';
import type {
  ContextUsageReading,
  ContextUsageSource,
} from './contextUsageView';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function reading(
  sessionId = 's-1',
  patch: Partial<ContextUsageReading['usage']> = {},
): ContextUsageReading {
  return {
    sessionId,
    usage: {
      modelName: 'neutral-model',
      totalTokens: 60,
      contextWindowSize: 100,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 10,
        mcpTools: 0,
        memoryFiles: 5,
        skills: 10,
        messages: 25,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
      ...patch,
    },
  };
}

function renderPanel(props: ComponentProps<typeof ContextUsagePanel>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const rerender = (next: ComponentProps<typeof ContextUsagePanel>) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ContextUsagePanel {...next} />
        </I18nProvider>,
      );
    });
  };
  rerender(props);
  return { container, rerender };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ContextUsagePanel neutral source', () => {
  it('reads through the source and renders the neutral reading', async () => {
    const read = vi.fn(async () => reading());
    const source: ContextUsageSource = { read };
    const { container } = renderPanel({ sessionId: 's-1', source });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].signal).toBeInstanceOf(AbortSignal);
    expect(container.textContent).toContain('neutral-model');
    expect(container.textContent).toContain('60.0%');
    expect(container.querySelector('[class*="remaining"]')?.textContent).toBe(
      'Remaining 40',
    );
    // Absent breakdown facts stay hidden.
    expect(container.textContent).not.toContain('Until auto-compression');
    expect(container.textContent).not.toContain('Autocompact buffer');
    expect(container.textContent).not.toContain('Free');
  });

  it('caps the trend at the last 12 readings', async () => {
    let current = reading('s-1', { totalTokens: 1 });
    const source: ContextUsageSource = { read: async () => current };
    const { container } = renderPanel({ sessionId: 's-1', source });
    await flush();
    for (let total = 2; total <= 14; total += 1) {
      current = reading('s-1', { totalTokens: total });
      await act(async () => {
        container
          .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
          .click();
      });
      await flush();
    }
    expect(container.textContent).toContain('Last 12 readings');
    expect(
      container.querySelector('svg[role="img"]')?.getAttribute('aria-label'),
    ).toBe('3 → 4 → 5 → 6 → 7 → 8 → 9 → 10 → 11 → 12 → 13 → 14');
  });

  it.each(['session', 'source', 'model', 'window', 'unknown window', 'zero'])(
    'resets the trend on a change of %s',
    async (change) => {
      let current = reading();
      const source = { read: async () => current };
      const { container, rerender } = renderPanel({ sessionId: 's-1', source });
      await flush();
      const refresh = () =>
        act(async () => {
          container
            .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
            .click();
        });
      current = reading('s-1', { totalTokens: 70 });
      await refresh();
      expect(
        container.querySelector('svg[aria-label="60 → 70"]'),
      ).not.toBeNull();
      const sessionId = change === 'session' ? 's-2' : 's-1';
      current = reading(sessionId, {
        totalTokens: change === 'zero' ? 0 : 80,
        modelName: change === 'model' ? 'other' : 'neutral-model',
        contextWindowSize: change === 'window' ? 200 : 100,
        contextWindowKnown: change !== 'unknown window',
      });
      if (change === 'session' || change === 'source') {
        rerender({
          sessionId,
          source: change === 'source' ? { ...source } : source,
        });
        await flush();
      } else await refresh();
      expect(container.querySelector('svg[role="img"]')).toBeNull();
    },
  );

  it('renders notices above the reading and unavailable on a null reading', async () => {
    const source: ContextUsageSource = { read: async () => null };
    const { container } = renderPanel({
      sessionId: 's-1',
      source,
      notices: <p>backend notice</p>,
    });
    await flush();
    expect(container.textContent).toContain('backend notice');
    expect(container.textContent).toContain(
      'Context usage is unavailable for this session',
    );
  });

  it('re-reads after a managed compressed result without a usage payload', async () => {
    const read = vi.fn(async () => reading());
    // Stable source identity: only the compression branch may trigger the
    // extra read, so deleting that branch fails this test.
    const source: ContextUsageSource = { read };
    const compress = vi.fn(async () => {});
    const controls = (result?: { kind: 'compressed' | 'noop' }) => ({
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      result,
      compress,
    });
    const { container, rerender } = renderPanel({
      sessionId: 's-1',
      source,
      controls: controls(),
    });
    await flush();
    const before = read.mock.calls.length;
    rerender({
      sessionId: 's-1',
      source,
      controls: controls({ kind: 'compressed' }),
    });
    await flush();
    expect(read.mock.calls.length).toBeGreaterThan(before);
    expect(container.textContent).toContain(
      'Compression completed. Context usage refreshed.',
    );
  });

  it('re-reads after a managed noop result (no revision bump)', async () => {
    const read = vi.fn(async () => reading());
    const source: ContextUsageSource = { read };
    const controls = (result?: { kind: 'noop' }) => ({
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      result,
      compress: vi.fn(async () => {}),
    });
    const { rerender } = renderPanel({
      sessionId: 's-1',
      source,
      controls: controls(),
    });
    await flush();
    const before = read.mock.calls.length;
    rerender({
      sessionId: 's-1',
      source,
      controls: controls({ kind: 'noop' }),
    });
    await flush();
    expect(read.mock.calls.length).toBeGreaterThan(before);
  });

  it('queues a compression re-read that lands while a read is in flight', async () => {
    let resolveRead!: (value: ContextUsageReading) => void;
    const deferred = new Promise<ContextUsageReading>((resolve) => {
      resolveRead = resolve;
    });
    const read = vi
      .fn()
      .mockReturnValueOnce(deferred)
      .mockResolvedValueOnce(reading('s-1', { totalTokens: 30 }));
    const source: ContextUsageSource = { read };
    const controls = (result?: { kind: 'compressed' }) => ({
      sessionId: 's-1',
      canCompress: true,
      compressing: false,
      result,
      compress: vi.fn(async () => {}),
    });
    const { container, rerender } = renderPanel({
      sessionId: 's-1',
      source,
      controls: controls(),
    });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    // Compression settles while the first read is still pending.
    rerender({
      sessionId: 's-1',
      source,
      controls: controls({ kind: 'compressed' }),
    });
    await flush();
    expect(read).toHaveBeenCalledTimes(1);
    resolveRead(reading('s-1', { totalTokens: 60 }));
    await flush();
    // The queued refresh runs once the in-flight read settles, and the stale
    // total never reaches the displayed reading or the trend.
    expect(read).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('30.0%');
    expect(container.querySelector('svg[role="img"]')).toBeNull();
    expect(container.textContent).not.toContain('Last 2 readings');
  });

  it('surfaces a source failure as a retryable hard error', async () => {
    let fail = true;
    const source: ContextUsageSource = {
      read: async () => {
        if (fail) throw new Error('read failed');
        return reading();
      },
    };
    const { container } = renderPanel({ sessionId: 's-1', source });
    await flush();
    expect(container.textContent).toContain('Failed to load context usage');
    fail = false;
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
    });
    await flush();
    expect(container.textContent).toContain('neutral-model');
  });

  it('drops a previous-session reading when the source switches sessions', async () => {
    const read = vi.fn(async ({ sessionId }: { sessionId: string }) =>
      sessionId === 's-1'
        ? reading('s-1')
        : reading('s-2', { modelName: 'model-two', totalTokens: 10 }),
    );
    const source = (sessionId: string): ContextUsageSource => ({
      read: () => read({ sessionId }),
    });
    const { container, rerender } = renderPanel({
      sessionId: 's-1',
      source: source('s-1'),
    });
    await flush();
    expect(container.textContent).toContain('60.0%');
    rerender({ sessionId: 's-2', source: source('s-2') });
    await flush();
    expect(read).toHaveBeenLastCalledWith({ sessionId: 's-2' });
    expect(container.textContent).toContain('model-two');
    expect(container.textContent).toContain('10.0%');
    expect(container.textContent).not.toContain('neutral-model');
  });
});
