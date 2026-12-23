// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import postcss from 'postcss';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebShellCustomizationProvider } from '../../customization';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { getTranslator, I18nProvider } from '../../i18n';
import { AR } from '../../i18n-ar';
import { JA } from '../../i18n-ja';
import { RU } from '../../i18n-ru';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import {
  ComposerCompressionStrip,
  type ComposerCompressionStripProps,
} from './ComposerCompressionStrip';
import {
  COMPOSER_COMPRESSION_STRIP_MESSAGES_AR,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_EN,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_JA,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_RU,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH_TW,
} from './composer-compression-strip-messages';
import {
  COMPOSER_COMPRESSION_NARROW_QUERY,
  buildComposerCompressionStripProps,
  isComposerCompressionHighWatermarkUsage,
} from './composer-compression-strip-policy';
import * as messagesReal from './composer-compression-strip-messages';
import * as messagesStub from './composer-compression-strip-messages.transcript-stub';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  streamingState: 'idle' as string,
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useStreamingState: () => mocks.streamingState,
  useTranscriptBlocks: () => [],
}));

const { StreamingStatus } = await import('../StreamingStatus');

const CONFIG_PATH = resolve(__dirname, '../../../vite.lib.config.ts');
const MESSAGE_MODULE =
  './client/components/composer/composer-compression-strip-messages.ts';
const MESSAGE_STUB =
  './client/components/composer/composer-compression-strip-messages.transcript-stub.ts';

function transcriptStubPairs(): string[][] {
  const source = readFileSync(CONFIG_PATH, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const start = source.indexOf('const TRANSCRIPT_STUBS = new Map(');
  if (start < 0) throw new Error('TRANSCRIPT_STUBS map not found');
  const end = source.indexOf('\n);', start);
  if (end < 0) throw new Error('TRANSCRIPT_STUBS map is not closed');
  const body = source.slice(start, end);
  const pairs: string[][] = [];
  for (const match of body.matchAll(/\[\s*'([^']+)',\s*'([^']+)',\s*\]/g)) {
    pairs.push([match[1]!, match[2]!]);
  }
  return pairs;
}

const roots: Root[] = [];
const originalMatchMedia = window.matchMedia;

function setNarrowViewport(narrow: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: narrow && query === COMPOSER_COMPRESSION_NARROW_QUERY,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
  mocks.streamingState = 'idle';
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: originalMatchMedia,
  });
  vi.useRealTimers();
});

function usageStatus(
  totalTokens: number,
  contextWindowSize: number,
  sessionId = 's1',
): DaemonSessionContextUsageStatus {
  return {
    v: 1,
    sessionId,
    workspaceCwd: '/w',
    usage: {
      modelName: 'qwen',
      totalTokens,
      contextWindowSize,
      breakdown: {
        systemPrompt: 0,
        builtinTools: 0,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: totalTokens,
        freeSpace: Math.max(0, contextWindowSize - totalTokens),
        autocompactBuffer: 0,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
    },
    formattedText: '',
  };
}

function controls(
  overrides: Partial<ContextCompressionControls> = {},
): ContextCompressionControls {
  return {
    canCompress: true,
    compressing: false,
    compress: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

async function mount(initial: ComposerCompressionStripProps) {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const render = (props: ComposerCompressionStripProps) =>
    act(async () => {
      root.render(
        <I18nProvider language="en">
          <ComposerCompressionStrip {...props} />
        </I18nProvider>,
      );
    });
  await render(initial);
  return {
    container,
    render,
    strip: () =>
      container.querySelector<HTMLElement>(
        '[data-web-shell-composer-compression]',
      ),
  };
}

const click = async (button: HTMLButtonElement) =>
  act(async () => button.click());

const buttonByText = (root: ParentNode, text: string) => {
  const button = Array.from(
    root.querySelectorAll<HTMLButtonElement>('button'),
  ).find((candidate) => candidate.textContent === text);
  if (!button) throw new Error(`button not found: ${text}`);
  return button;
};

describe('ComposerCompressionStrip', () => {
  it('stays hidden at high watermark and while compressing on both wide and narrow viewports', async () => {
    for (const narrow of [false, true]) {
      setNarrowViewport(narrow);
      const high = await mount({
        controls: controls(),
        tokenCount: 92_000,
        contextWindow: 100_000,
        sessionId: 's1',
      });
      expect(high.strip()).toBeNull();

      await high.render({
        controls: controls({ compressing: true, canCompress: false }),
        tokenCount: 92_000,
        contextWindow: 100_000,
        sessionId: 's1',
        onCancelCompress: vi.fn(),
      });
      expect(high.strip()).toBeNull();
    }
  });

  it('compares usage before and after completion and auto-hides after 5s', async () => {
    vi.useFakeTimers();
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });

    await h.render({
      controls: controls({ compressing: true, compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({
        compress,
        result: { kind: 'completed', usage: usageStatus(21_500, 100_000) },
      }),
      tokenCount: 21_500,
      contextWindow: 100_000,
      sessionId: 's1',
    });

    expect(h.strip()?.dataset['state']).toBe('result');
    expect(h.strip()?.dataset['result']).toBe('completed');
    expect(h.strip()?.dataset['compact']).toBe('true');
    expect(h.strip()?.getAttribute('role')).toBe('status');
    expect(h.strip()?.textContent).toContain(
      'Context compressed: 84.2% → 21.5% (released 62.7k tokens)',
    );

    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(h.strip()).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(h.strip()).toBeNull();
  });

  it('uses compact result copy on narrow viewports so metrics stay untruncated', async () => {
    setNarrowViewport(true);
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({
        result: {
          kind: 'completed',
          usage: usageStatus(20_000, 100_000, 's-narrow'),
        },
      }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(h.strip()?.dataset['compact']).toBe('true');
    expect(h.strip()?.textContent).toContain(
      'Compressed 84.2% → 20.0% (-64.2k)',
    );

    await h.render({
      controls: controls({ result: { kind: 'failed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
    });
    expect(h.strip()?.textContent).toContain('Compression failed');
    expect(h.strip()?.textContent).toContain('Retry');

    await h.render({
      controls: controls({ result: { kind: 'refreshFailed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's-narrow',
      onOpenContextUsage: vi.fn(),
    });
    expect(h.strip()?.textContent).toContain('Compressed; refresh failed');
    expect(h.strip()?.textContent).toContain('View');
    expect(h.strip()?.textContent).not.toContain('View details');
  });

  it('renders comparison without released tokens when compression frees nothing', async () => {
    vi.useFakeTimers();
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await h.render({
      controls: controls({
        result: { kind: 'completed', usage: usageStatus(84_200, 100_000) },
      }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    const text = h.strip()?.textContent ?? '';
    expect(text).toContain('Context compressed: 84.2% → 84.2%');
    expect(text).not.toContain('released');
  });

  it('invokes the host focus handoff after result actions', async () => {
    const onReturnFocus = vi.fn();
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      controls: controls({
        canCompress: false,
        result: { kind: 'failed' },
        compress,
      }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
      onReturnFocus,
    });
    await click(
      h
        .strip()!
        .querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!,
    );
    expect(onReturnFocus).toHaveBeenCalledTimes(1);

    await h.render({
      controls: controls({
        canCompress: true,
        result: { kind: 'failed' },
        compress,
      }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
      onReturnFocus,
    });
    await click(buttonByText(h.strip()!, 'Retry'));
    expect(onReturnFocus).toHaveBeenCalledTimes(2);
  });

  it('dismisses completed feedback immediately with the close button', async () => {
    const h = await mount({
      controls: controls({
        result: { kind: 'completed', usage: usageStatus(20_000, 100_000) },
      }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('result');
    await click(
      h
        .strip()!
        .querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!,
    );
    expect(h.strip()).toBeNull();
  });

  it('compares compressed results from refreshed props and falls back without a prior reading', async () => {
    vi.useFakeTimers();
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await h.render({
      controls: controls({ result: { kind: 'compressed' } }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.textContent).toContain(
      'Context compressed: 84.2% → 20.0% (released 64.2k tokens)',
    );

    const withoutBefore = await mount({
      controls: controls({
        result: { kind: 'completed', usage: usageStatus(20_000, 100_000) },
      }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(withoutBefore.strip()?.textContent).toContain(
      'Context compression completed.',
    );
  });

  it('ignores completed usage from a different session when choosing the after reading', async () => {
    vi.useFakeTimers();
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await h.render({
      controls: controls({
        result: {
          kind: 'completed',
          usage: usageStatus(20_000, 100_000, 's2'),
        },
      }),
      tokenCount: 90_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    const text = h.strip()?.textContent ?? '';
    expect(text).toContain('Context compressed: 84.2% → 90.0%');
    expect(text).not.toContain('released');
    expect(text).not.toContain('20.0%');
  });

  it('captures a fresh pre-compression reading when the session changes mid-compression', async () => {
    vi.useFakeTimers();
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await h.render({
      controls: controls({ compressing: true }),
      tokenCount: 90_000,
      contextWindow: 100_000,
      sessionId: 's2',
    });
    await h.render({
      controls: controls({
        result: {
          kind: 'completed',
          usage: usageStatus(20_000, 100_000, 's2'),
        },
      }),
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's2',
    });
    expect(h.strip()?.textContent).toContain(
      'Context compressed: 90.0% → 20.0% (released 70.0k tokens)',
    );
  });

  it('shows noop feedback and auto-hides it after 4s', async () => {
    vi.useFakeTimers();
    const h = await mount({
      controls: controls({ result: { kind: 'noop' } }),
      tokenCount: 10_000,
      contextWindow: 100_000,
    });
    expect(h.strip()?.textContent).toContain('No compression needed.');
    await act(async () => vi.advanceTimersByTimeAsync(3999));
    expect(h.strip()).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(h.strip()).toBeNull();
  });

  it('keeps failed, cancelled, and interrupted feedback persistent and closes cleanly', async () => {
    vi.useFakeTimers();
    const compress = vi.fn().mockResolvedValue(undefined);
    const failed = { kind: 'failed' as const };
    const h = await mount({
      controls: controls({ canCompress: false, result: failed, compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    expect(h.strip()?.dataset['result']).toBe('failed');
    expect(h.strip()?.getAttribute('role')).toBe('alert');
    expect(h.strip()?.textContent).toContain('Context compression failed.');
    expect(buttonByText(h.strip()!, 'Retry').disabled).toBe(true);

    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(h.strip()).not.toBeNull();

    await h.render({
      controls: controls({ canCompress: true, result: failed, compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    const retry = buttonByText(h.strip()!, 'Retry');
    expect(retry.disabled).toBe(false);
    await click(retry);
    expect(compress).toHaveBeenCalledOnce();

    const dismiss = h
      .strip()!
      .querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!;
    await click(dismiss);
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({
        canCompress: true,
        result: { kind: 'cancelled' },
        compress,
      }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    expect(h.strip()?.textContent).toContain('Context compression cancelled.');
    await h.render({
      controls: controls({
        canCompress: true,
        result: { kind: 'interrupted' },
        compress,
      }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    expect(h.strip()?.textContent).toContain(
      'Context compression was interrupted.',
    );
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(h.strip()).not.toBeNull();
  });

  it('offers details for refreshFailed when a destination exists', async () => {
    const onOpenContextUsage = vi.fn();
    const h = await mount({
      controls: controls({ result: { kind: 'refreshFailed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      onOpenContextUsage,
    });
    expect(h.strip()?.getAttribute('role')).toBe('alert');
    expect(h.strip()?.textContent).toContain(
      'Context compression completed, but usage could not be refreshed.',
    );
    await click(buttonByText(h.strip()!, 'View details'));
    expect(onOpenContextUsage).toHaveBeenCalledOnce();

    await h.render({
      controls: controls({ result: { kind: 'refreshFailed' } }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    expect(
      Array.from(h.strip()!.querySelectorAll('button')).some(
        (button) => button.textContent === 'View details',
      ),
    ).toBe(false);
  });

  it('keeps message keys identical across all five locales and registers them in catalogs', () => {
    const enKeys = Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_EN).sort();
    expect(Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH).sort()).toEqual(
      enKeys,
    );
    expect(
      Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH_TW).sort(),
    ).toEqual(enKeys);
    expect(Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_RU).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_AR).sort()).toEqual(
      enKeys,
    );
    expect(Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_JA).sort()).toEqual(
      enKeys,
    );
    for (const catalog of [ZH, ZH_TW, RU, AR, JA]) {
      for (const key of enKeys) {
        expect(catalog).toHaveProperty(key);
      }
    }
    expect(
      COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH[
        'composerCompression.stripCompressing'
      ],
    ).toBe('正在压缩上下文…');
  });

  it('translates every key away from English and keeps zh-TW free of Simplified-only glyphs', () => {
    const vars = {
      from: '84.2',
      to: '21.5',
      released: '62.7k',
    };
    const parameterized: Record<string, string[]> = {
      'composerCompression.completedComparison': ['84.2', '21.5', '62.7k'],
      'composerCompression.completedComparisonNoRelease': ['84.2', '21.5'],
      'composerCompression.compactCompletedComparison': [
        '84.2',
        '21.5',
        '62.7k',
      ],
      'composerCompression.compactCompletedComparisonNoRelease': [
        '84.2',
        '21.5',
      ],
    };
    expect(
      Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_EN)
        .filter(
          (key) =>
            typeof COMPOSER_COMPRESSION_STRIP_MESSAGES_EN[key] === 'function',
        )
        .sort(),
    ).toEqual(Object.keys(parameterized).sort());
    for (const key of Object.keys(COMPOSER_COMPRESSION_STRIP_MESSAGES_EN)) {
      const en = getTranslator('en')(key, vars);
      expect(en).not.toBe(key);
      for (const fragment of parameterized[key] ?? []) {
        expect(en).toContain(fragment);
      }
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar', 'ja'] as const) {
        const translated = getTranslator(language)(key, vars);
        expect(translated).not.toBe(key);
        expect(`${language}:${key}`).not.toBe(`${language}:${translated}`);
        expect(translated).not.toBe(en);
        for (const fragment of parameterized[key] ?? []) {
          expect(translated).toContain(fragment);
        }
        if (language === 'zh-TW') {
          expect(`${key}: ${translated}`).not.toMatch(SIMPLIFIED_ONLY_GLYPHS);
        }
      }
    }
  });

  it('keeps one empty transcript stub per real export and wires TRANSCRIPT_STUBS', () => {
    expect(Object.keys(messagesStub).sort()).toEqual(
      Object.keys(messagesReal).sort(),
    );
    for (const value of Object.values(messagesStub)) {
      expect(value).toEqual({});
    }
    const pairs = transcriptStubPairs();
    expect(pairs.filter(([from]) => from === MESSAGE_MODULE)).toEqual([
      [MESSAGE_MODULE, MESSAGE_STUB],
    ]);
  });

  it('pins frameless compact stylesheet rules in ComposerStatusStack and ComposerCompressionStrip', () => {
    const stackCss = postcss.parse(
      readFileSync(
        resolve(__dirname, '../ComposerStatusStack.module.css'),
        'utf8',
      ),
    );
    let hasFramelessStack = false;
    stackCss.walkRules((rule) => {
      if (rule.selector.includes("[data-compact='true']")) {
        const decls = new Map<string, string>();
        rule.walkDecls((d) => decls.set(d.prop, d.value));
        if (
          decls.get('border') === '0' &&
          decls.get('background') === 'transparent'
        ) {
          hasFramelessStack = true;
        }
      }
    });
    expect(hasFramelessStack).toBe(true);

    const stripCss = postcss.parse(
      readFileSync(
        resolve(__dirname, 'ComposerCompressionStrip.module.css'),
        'utf8',
      ),
    );
    let compactHeight: string | undefined;
    stripCss.walkRules((rule) => {
      if (rule.selector.trim() === '.root') {
        rule.walkDecls('min-height', (d) => {
          compactHeight = d.value;
        });
      }
    });
    expect(compactHeight).toBe('24px');
  });
});

describe('StreamingStatus compression reuse', () => {
  it('surfaces active compression in a single line on both wide and narrow viewports', () => {
    for (const [narrow, expectedLabel] of [
      [false, 'Compressing context…'],
      [true, 'Compressing…'],
    ] as const) {
      setNarrowViewport(narrow);
      mocks.streamingState = 'idle';
      const onCancelCompress = vi.fn();
      const onReturnFocus = vi.fn();
      const onTurnCancel = vi.fn();
      const container = document.createElement('div');
      document.body.append(container);
      const root = createRoot(container);
      roots.push(root);
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus
                onCancel={onTurnCancel}
                compression={{
                  controls: controls({
                    canCompress: false,
                    compressing: true,
                    canCancel: true,
                  }),
                  onCancelCompress,
                  onReturnFocus,
                }}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
      const status = container.querySelector<HTMLElement>(
        '[data-web-shell-streaming-status]',
      );
      expect(status?.dataset['compressionStatus']).toBe('compressing');
      expect(status?.textContent).toContain(expectedLabel);
      const cancelBtn = status?.querySelector<HTMLButtonElement>(
        '[data-web-shell-streaming-cancel]',
      );
      expect(cancelBtn?.textContent).toBe('Cancel');
      act(() => cancelBtn?.click());
      expect(onCancelCompress).toHaveBeenCalledTimes(1);
      expect(onReturnFocus).toHaveBeenCalledTimes(1);
      expect(onTurnCancel).not.toHaveBeenCalled();

      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus
                onCancel={onTurnCancel}
                compression={{
                  controls: controls({
                    canCompress: false,
                    compressing: true,
                    canCancel: false,
                  }),
                  onCancelCompress,
                }}
              />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
      expect(
        container.querySelector('[data-web-shell-streaming-cancel]'),
      ).toBeNull();
    }
  });
});

describe('composer compression strip policy', () => {
  it('checks the 80% high-watermark helper and builds normalized props', () => {
    expect(isComposerCompressionHighWatermarkUsage(0, 0)).toBe(false);
    expect(isComposerCompressionHighWatermarkUsage(79_999, 100_000)).toBe(
      false,
    );
    expect(isComposerCompressionHighWatermarkUsage(80_000, 100_000)).toBe(true);

    const compress = vi.fn().mockResolvedValue(undefined);
    const cancelCompress = vi.fn();
    const onOpenContextUsage = vi.fn();
    const onReturnFocus = vi.fn();
    const built = buildComposerCompressionStripProps(
      controls({ compress, cancelCompress }),
      84_200,
      undefined,
      'session-42',
      onOpenContextUsage,
      onReturnFocus,
    );
    expect(built).toEqual({
      controls: expect.objectContaining({ compress, cancelCompress }),
      tokenCount: 84_200,
      contextWindow: 0,
      sessionId: 'session-42',
      onCancelCompress: cancelCompress,
      onOpenContextUsage,
      onReturnFocus,
    });
    const missingSession = buildComposerCompressionStripProps(
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(missingSession.sessionId).toBeUndefined();
    expect(missingSession.onCancelCompress).toBeUndefined();
  });
});
