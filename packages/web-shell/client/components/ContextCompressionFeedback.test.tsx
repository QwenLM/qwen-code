// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider } from '../i18n';
import { ContextCompressionFeedback } from './ContextCompressionFeedback';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  vi.useRealTimers();
});

function usage(
  totalTokens = 21_500,
  contextWindowSize = 100_000,
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId: 's-1',
    workspaceCwd: '/workspace',
    formattedText: '',
    usage: {
      modelName: 'test',
      totalTokens,
      contextWindowSize,
      breakdown: {
        systemPrompt: 10,
        builtinTools: 5,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: totalTokens - 15,
        freeSpace: contextWindowSize - totalTokens,
        autocompactBuffer: 10,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: true,
    },
  };
}

function render(
  props: ComponentProps<typeof ContextCompressionFeedback>,
  language = 'en',
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const rerender = (
    next: ComponentProps<typeof ContextCompressionFeedback>,
    nextLanguage = language,
  ) => {
    act(() => {
      root.render(
        <I18nProvider language={nextLanguage}>
          <ContextCompressionFeedback {...next} />
        </I18nProvider>,
      );
    });
  };
  rerender(props, language);
  return { container, rerender };
}

describe('ContextCompressionFeedback', () => {
  it('ticks elapsed seconds only while compressing and cleans the interval up', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T00:00:00.000Z'));
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const { container, rerender } = render({
      controls: {
        compressing: true,
        startedAt: Date.now(),
        canCompress: false,
      },
    });
    expect(container.querySelector('svg')).not.toBeNull();
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context… 0s',
    );
    act(() => vi.advanceTimersByTime(5_000));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context… 5s',
    );
    rerender({
      controls: {
        compressing: false,
        canCompress: true,
        result: { kind: 'failed' },
      },
    });
    expect(clearIntervalSpy).toHaveBeenCalled();
    const calls = clearIntervalSpy.mock.calls.length;
    act(() => vi.advanceTimersByTime(5_000));
    expect(clearIntervalSpy).toHaveBeenCalledTimes(calls);
  });

  it('clears the elapsed interval on unmount', () => {
    vi.useFakeTimers();
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    render({
      controls: {
        compressing: true,
        canCompress: false,
        startedAt: Date.now(),
      },
    });
    const root = roots.pop()!;
    const calls = clearIntervalSpy.mock.calls.length;
    act(() => root.unmount());
    expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(calls);
  });

  it('starts its fallback clock when a compressing backend has no startedAt', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-14T00:00:00.000Z'));
    const { container } = render({
      controls: { compressing: true, canCompress: false },
    });
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context… 0s',
    );
    act(() => vi.advanceTimersByTime(2_000));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context… 2s',
    );
  });

  it('shows a before/after comparison with released tokens in each locale', () => {
    const result = {
      kind: 'completed' as const,
      usage: usage(),
      beforeTokens: 84_200,
      beforeContextWindow: 100_000,
      afterTokens: 21_500,
      contextWindow: 100_000,
    };
    const en = render({ controls: { compressing: false, result } });
    expect(en.container.textContent).toBe(
      'Compressed: 84.2% → 21.5% (released 62.7k tokens)',
    );
    const zh = render({ controls: { compressing: false, result } }, 'zh-CN');
    expect(zh.container.textContent).toBe(
      '已压缩：84.2% → 21.5%（释放 62.7k tokens）',
    );
  });

  it.each([
    [
      'missing before reading',
      {
        kind: 'completed' as const,
        usage: usage(),
        afterTokens: 21_500,
        contextWindow: 100_000,
      },
      'Compression completed. Context usage refreshed.',
    ],
    [
      'usage grew',
      {
        kind: 'completed' as const,
        usage: usage(40_000),
        beforeTokens: 30_000,
        beforeContextWindow: 100_000,
        afterTokens: 40_000,
        contextWindow: 100_000,
      },
      'Compression completed. Context usage refreshed.',
    ],
    [
      'unknown before window',
      {
        kind: 'completed' as const,
        usage: usage(),
        beforeTokens: 80_000,
        afterTokens: 21_500,
        contextWindow: 100_000,
      },
      'Compressed: 80k → 21.5k tokens',
    ],
    [
      'changed context window',
      {
        kind: 'completed' as const,
        usage: usage(60, 100),
        beforeTokens: 338,
        beforeContextWindow: 1_000,
        afterTokens: 60,
        contextWindow: 100,
      },
      'Compressed: 338 → 60 tokens',
    ],
  ])(
    'degrades completed feedback without negative release: %s',
    (_, result, text) => {
      const { container } = render({
        controls: { compressing: false, result },
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        text,
      );
      expect(container.textContent).not.toContain('-');
    },
  );

  it('shows a concise failure reason and retries in place', () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const { container, rerender } = render({
      controls: {
        compressing: false,
        canCompress: true,
        compress,
        result: { kind: 'failed', message: 'Provider unavailable' },
      },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed: Provider unavailable',
    );
    const retry = Array.from(container.querySelectorAll('button')).find(
      (button) => button.textContent === 'Retry',
    )!;
    act(() => retry.click());
    expect(compress).toHaveBeenCalledOnce();

    rerender({
      controls: {
        compressing: false,
        canCompress: false,
        disabledReason: 'busy',
        compress,
        result: { kind: 'failed' },
      },
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      'Compression failed. You can try again.',
    );
    expect(
      Array.from(container.querySelectorAll('button')).find(
        (button) => button.textContent === 'Retry',
      ),
    ).toBeUndefined();
    expect(
      container.querySelector('[data-context-compression-disabled-reason]')
        ?.textContent,
    ).toBe(
      'A turn is running. Wait for it to finish before compressing context.',
    );
  });

  it('renders precise disabled reasons only when idle and hides dismissed results', () => {
    const { container, rerender } = render({
      controls: {
        compressing: false,
        canCompress: false,
        disabledReason: 'unsupported',
      },
    });
    expect(
      container.querySelector('[data-context-compression-disabled-reason]')
        ?.textContent,
    ).toBe('This backend does not support compressing context.');

    rerender({
      controls: {
        compressing: true,
        canCompress: false,
        disabledReason: 'unsupported',
      },
    });
    expect(
      container.querySelector('[data-context-compression-disabled-reason]'),
    ).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Compressing context… 0s',
    );

    rerender({
      showResult: false,
      controls: {
        compressing: false,
        canCompress: false,
        disabledReason: 'goal_blocked',
        result: { kind: 'failed' },
      },
    });
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(
      container.querySelector('[data-context-compression-disabled-reason]')
        ?.textContent,
    ).toBe('A Goal is active. Pause or finish it before compressing context.');
  });
});
