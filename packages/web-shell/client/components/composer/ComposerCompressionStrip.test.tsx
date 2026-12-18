// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import postcss from 'postcss';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContextCompressionControls } from '../../hooks/useContextUsageControls';
import { getTranslator, I18nProvider } from '../../i18n';
import { SIMPLIFIED_ONLY_GLYPHS } from '../../test/zh-tw-glyphs';
import { AR } from '../../i18n-ar';
import { RU } from '../../i18n-ru';
import { ZH } from '../../i18n-zh-cn';
import { ZH_TW } from '../../i18n-zh-tw';
import {
  ComposerCompressionStrip,
  type ComposerCompressionStripProps,
} from './ComposerCompressionStrip';
import {
  COMPOSER_COMPRESSION_STRIP_MESSAGES_AR,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_EN,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_RU,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH,
  COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH_TW,
} from './composer-compression-strip-messages';
import {
  buildComposerCompressionStripProps,
  composerCompressionHighWatermarkLevel,
} from './composer-compression-strip-policy';
import * as messagesReal from './composer-compression-strip-messages';
import * as messagesStub from './composer-compression-strip-messages.transcript-stub';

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

function mediaRuleDeclarations(sheet: postcss.Root, mediaQuery: string) {
  const entries: Array<{
    selector: string;
    declarations: Record<string, string>;
  }> = [];
  sheet.walkAtRules('media', (atRule) => {
    if (!atRule.params.includes(mediaQuery)) return;
    atRule.walkRules((rule) => {
      rule.walkDecls((decl) => {
        for (const selector of rule.selectors) {
          entries.push({
            selector,
            declarations: { [decl.prop]: decl.value },
          });
        }
      });
    });
  });
  return entries;
}

function declarationsFor(
  sheet: postcss.Root,
  mediaQuery: string,
  selector: string,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const entry of mediaRuleDeclarations(sheet, mediaQuery)) {
    if (entry.selector === selector) {
      Object.assign(merged, entry.declarations);
    }
  }
  return merged;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];

afterEach(async () => {
  await act(async () => roots.splice(0).forEach((root) => root.unmount()));
  document.body.replaceChildren();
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
  it('shows elapsed time and optional cancel/view actions while compressing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const onCancelCompress = vi.fn();
    const onOpenContextUsage = vi.fn();
    const h = await mount({
      controls: controls({ compressing: true, canCompress: false }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
      onCancelCompress,
      onOpenContextUsage,
    });

    expect(h.strip()?.dataset['state']).toBe('compressing');
    expect(h.strip()?.getAttribute('role')).toBe('status');
    expect(h.strip()?.textContent).toContain('Compressing context…');
    expect(h.strip()?.textContent).toContain('0s');
    const elapsed = () =>
      Array.from(h.strip()!.querySelectorAll('span')).find((span) =>
        /^\d+s$/.test(span.textContent ?? ''),
      );
    expect(elapsed()?.textContent).toBe('0s');
    expect(elapsed()?.getAttribute('aria-hidden')).toBe('true');

    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(h.strip()?.textContent).toContain('6s');
    expect(elapsed()?.textContent).toBe('6s');
    expect(elapsed()?.getAttribute('aria-hidden')).toBe('true');

    await click(buttonByText(h.strip()!, 'Cancel'));
    await click(buttonByText(h.strip()!, 'View'));
    expect(onCancelCompress).toHaveBeenCalledOnce();
    expect(onOpenContextUsage).toHaveBeenCalledOnce();
  });

  it('omits optional compressing actions when the host does not provide them', async () => {
    const h = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 84_200,
      contextWindow: 100_000,
    });
    expect(h.strip()?.querySelectorAll('button')).toHaveLength(0);
  });

  it('hides Cancel once the compression request can no longer be cancelled', async () => {
    const h = await mount({
      controls: controls({ compressing: true, canCancel: false }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      onCancelCompress: vi.fn(),
    });
    expect(h.strip()?.querySelectorAll('button')).toHaveLength(0);
  });

  it('compares usage before and after completion and auto-hides after 5s', async () => {
    vi.useFakeTimers();
    const compress = vi.fn().mockResolvedValue(undefined);
    let nextControls = controls({ compress });
    const h = await mount({
      controls: nextControls,
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });

    nextControls = controls({ compressing: true, compress });
    await h.render({
      controls: nextControls,
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    nextControls = controls({
      compress,
      result: { kind: 'completed', usage: usageStatus(21_500, 100_000) },
    });
    await h.render({
      controls: nextControls,
      tokenCount: 21_500,
      contextWindow: 100_000,
      sessionId: 's1',
    });

    expect(h.strip()?.dataset['state']).toBe('result');
    expect(h.strip()?.dataset['result']).toBe('completed');
    expect(h.strip()?.getAttribute('role')).toBe('status');
    expect(h.strip()?.textContent).toContain(
      'Context compressed: 84.2% → 21.5% (released 62.7k tokens)',
    );

    await act(async () => vi.advanceTimersByTimeAsync(4999));
    expect(h.strip()).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1));
    expect(h.strip()).toBeNull();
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

  it('invokes the host focus handoff after actions that replace focused controls', async () => {
    const onReturnFocus = vi.fn();
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
      onReturnFocus,
    });
    await click(buttonByText(h.strip()!, 'Compress now'));
    expect(onReturnFocus).toHaveBeenCalledTimes(1);
    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    expect(onReturnFocus).toHaveBeenCalledTimes(2);

    await h.render({
      controls: controls({ compressing: true, canCompress: false }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
      onCancelCompress: vi.fn(),
      onReturnFocus,
    });
    await click(buttonByText(h.strip()!, 'Cancel'));
    expect(onReturnFocus).toHaveBeenCalledTimes(3);

    await h.render({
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
    expect(onReturnFocus).toHaveBeenCalledTimes(4);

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
    expect(onReturnFocus).toHaveBeenCalledTimes(5);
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

  it('keeps failed feedback persistent, disables retry without permission, and closes on demand', async () => {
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
    expect(h.strip()?.dataset['state']).toBe('high-watermark');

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

  it('guides high-watermark usage, remembers ignored thresholds, and resets per session', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
    expect(h.strip()?.textContent).toContain(
      'Context usage is 84.2%. Compress manually to keep responses responsive.',
    );
    await click(buttonByText(h.strip()!, 'Compress now'));
    expect(compress).toHaveBeenCalledOnce();

    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({ compress }),
      tokenCount: 85_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({ compress }),
      tokenCount: 91_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
    expect(h.strip()?.textContent).toContain('91.2%');

    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    expect(h.strip()).toBeNull();
    await h.render({
      controls: controls({ compress }),
      tokenCount: 95_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();
    await h.render({
      controls: controls({ compress }),
      tokenCount: 100_100,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).not.toBeNull();

    await h.render({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's2',
    });
    expect(h.strip()?.textContent).toContain('84.2%');
  });

  it('pins exact high-watermark thresholds at 80, 90, and 100 percent', async () => {
    const compress = vi.fn().mockResolvedValue(undefined);
    expect(composerCompressionHighWatermarkLevel(80)).toBe(80);
    expect(composerCompressionHighWatermarkLevel(89.999)).toBe(80);
    expect(composerCompressionHighWatermarkLevel(90)).toBe(90);
    expect(composerCompressionHighWatermarkLevel(99.999)).toBe(90);
    expect(composerCompressionHighWatermarkLevel(100)).toBe(100);

    const h = await mount({
      controls: controls({ compress }),
      tokenCount: 80_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
    await h.render({
      controls: controls({ compress }),
      tokenCount: 79_999,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();
    await h.render({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    await h.render({
      controls: controls({ compress }),
      tokenCount: 89_999,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();
    await h.render({
      controls: controls({ compress }),
      tokenCount: 90_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    await h.render({
      controls: controls({ compress }),
      tokenCount: 99_999,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()).toBeNull();
    await h.render({
      controls: controls({ compress }),
      tokenCount: 100_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
  });

  it('requires compress permission and >=80% for the high-watermark strip', async () => {
    const below = await mount({
      controls: controls(),
      tokenCount: 79_900,
      contextWindow: 100_000,
    });
    expect(below.strip()).toBeNull();

    const disabled = await mount({
      controls: controls({ canCompress: false }),
      tokenCount: 90_000,
      contextWindow: 100_000,
    });
    expect(disabled.strip()).toBeNull();

    const result = await mount({
      controls: controls({ result: { kind: 'noop' } }),
      tokenCount: 90_000,
      contextWindow: 100_000,
    });
    expect(result.strip()?.dataset['state']).toBe('result');

    const compressing = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 90_000,
      contextWindow: 100_000,
    });
    expect(compressing.strip()?.dataset['state']).toBe('compressing');
  });

  it('allows the ignored high-watermark to return after a completed compression', async () => {
    vi.useFakeTimers();
    const compress = vi.fn().mockResolvedValue(undefined);
    const h = await mount({
      controls: controls({ compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    await click(h.strip()!.querySelector('button[aria-label="Ignore"]')!);
    expect(h.strip()).toBeNull();

    await h.render({
      controls: controls({ compressing: true, compress }),
      tokenCount: 84_200,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('compressing');

    const completed = controls({
      compress,
      result: { kind: 'completed', usage: usageStatus(20_000, 100_000) },
    });
    await h.render({
      controls: completed,
      tokenCount: 20_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('result');
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(h.strip()).toBeNull();

    await h.render({
      controls: completed,
      tokenCount: 81_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(h.strip()?.dataset['state']).toBe('high-watermark');
    expect(h.strip()?.textContent).toContain('81.0%');
  });

  it('keeps all five locale packs complete and wired into the catalogs', () => {
    const packs = {
      en: COMPOSER_COMPRESSION_STRIP_MESSAGES_EN,
      zh: COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH,
      zhTw: COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH_TW,
      ru: COMPOSER_COMPRESSION_STRIP_MESSAGES_RU,
      ar: COMPOSER_COMPRESSION_STRIP_MESSAGES_AR,
    };
    const keys = Object.keys(packs.en).sort();
    for (const pack of Object.values(packs)) {
      expect(Object.keys(pack).sort()).toEqual(keys);
      for (const value of Object.values(pack)) {
        expect(typeof value === 'function' ? value({}) : value).toBeTruthy();
      }
    }
    const catalogs = [ZH, ZH_TW, RU, AR];
    for (const catalog of catalogs) {
      for (const key of keys) {
        expect(catalog[key]).toBeDefined();
      }
    }
    expect(
      COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH[
        'composerCompression.completedComparison'
      ]({ from: '84.2', to: '21.5', released: '62.7k' }),
    ).toBe('上下文已压缩：84.2% → 21.5%（释放 62.7k tokens）');
    expect(
      COMPOSER_COMPRESSION_STRIP_MESSAGES_ZH[
        'composerCompression.highWatermark'
      ]({ percent: '84.2' }),
    ).toBe('上下文已用 84.2%，建议手动压缩以保持响应质量');
  });

  it('translates every key away from English and keeps zh-TW free of Simplified-only glyphs', () => {
    const vars = {
      seconds: 6,
      from: '84.2',
      to: '21.5',
      released: '62.7k',
      percent: '84.2',
    };
    const parameterized: Record<string, string[]> = {
      'composerCompression.elapsed': ['6'],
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
      'composerCompression.highWatermark': ['84.2'],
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
      for (const language of ['zh-CN', 'zh-TW', 'ru', 'ar'] as const) {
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

  it('pins touch targets and reduced-motion handling to their rules', () => {
    const css = readFileSync(
      resolve(__dirname, 'ComposerCompressionStrip.module.css'),
      'utf8',
    );
    const sheet = postcss.parse(css);
    for (const selector of [
      '.action',
      '.primaryAction',
      '.ignoreAction',
      '.iconButton',
    ]) {
      const declarations = declarationsFor(sheet, 'pointer: coarse', selector);
      expect(declarations['min-width']).toBe('44px');
      expect(declarations['min-height']).toBe('44px');
    }
    expect(
      declarationsFor(sheet, 'prefers-reduced-motion: reduce', '.spinner')[
        'animation'
      ],
    ).toBe('none');
  });
});

describe('composer compression strip policy', () => {
  it('gates visibility from rendered controls and usage readings', async () => {
    const missingControls = await mount({
      controls: undefined,
      tokenCount: 100_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(missingControls.strip()).toBeNull();

    const unknownUsage = await mount({
      controls: controls(),
      tokenCount: 0,
      contextWindow: 0,
      sessionId: 's1',
    });
    expect(unknownUsage.strip()).toBeNull();

    const compressing = await mount({
      controls: controls({ compressing: true }),
      tokenCount: 0,
      contextWindow: 0,
      sessionId: 's1',
    });
    expect(compressing.strip()?.dataset['state']).toBe('compressing');

    const failed = await mount({
      controls: controls({ result: { kind: 'failed' } }),
      tokenCount: 0,
      contextWindow: 0,
      sessionId: 's1',
    });
    expect(failed.strip()?.dataset['state']).toBe('result');

    const below = await mount({
      controls: controls(),
      tokenCount: 79_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(below.strip()).toBeNull();

    const high = await mount({
      controls: controls(),
      tokenCount: 84_000,
      contextWindow: 100_000,
      sessionId: 's1',
    });
    expect(high.strip()?.dataset['state']).toBe('high-watermark');
  });

  it('builds normalized props from host inputs', () => {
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
