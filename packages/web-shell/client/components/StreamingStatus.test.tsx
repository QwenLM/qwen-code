// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, type ReactNode } from 'react';
import postcss, { type AtRule, type ChildNode, type Rule } from 'postcss';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { formatPeerDisplay } from '@qwen-code/qwen-code-core';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider, type WebShellLanguage } from '../i18n';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mocks = vi.hoisted(() => ({
  streamingState: 'responding' as string,
  blocks: [] as DaemonTranscriptBlock[],
}));
vi.mock('@qwen-code/web-shell/daemon-react-sdk', () => ({
  useStreamingState: () => mocks.streamingState,
  useTranscriptBlocks: () => mocks.blocks,
}));

const { StreamingStatus } = await import('./StreamingStatus');

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  mocks.streamingState = 'responding';
  mocks.blocks = [];
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function render(
  customization: WebShellCustomization = {},
  props: {
    showResponseTokensPerSecond?: boolean;
    hasActivePrompt?: boolean;
    startedAt?: number;
    backgroundLabel?: string;
    backgroundKind?: string;
    trailing?: ReactNode;
    onCancel?: () => void;
    onRetryNow?: () => void;
    cancelArmed?: boolean;
    cancelHint?: boolean;
    retryStatus?: {
      attempt: number;
      maxRetries: number;
      delayMs: number;
      retryAt: number;
      statusCode?: number;
      phase?: 'http' | 'rate_limit';
      errorMessage?: string;
    };
  } = {},
  language: WebShellLanguage = 'en',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellCustomizationProvider value={customization}>
          <StreamingStatus {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function labelText(container: HTMLElement): string | undefined {
  const status = container.firstElementChild;
  // Direct children only: spinner span, optional background label span, meta
  // span — the label is the middle one. The token-estimate span nests inside
  // meta.
  const spans = status?.querySelectorAll(':scope > span') ?? [];
  return spans.length === 3 ? (spans[1]?.textContent ?? '') : undefined;
}

function cancelButton(container: HTMLElement): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(
    'button[data-web-shell-streaming-cancel]',
  );
  if (!button) throw new Error('cancel hint button not rendered');
  return button;
}

describe('StreamingStatus status line', () => {
  it('renders spinner and metadata without any rotating loading phrase', () => {
    vi.useFakeTimers();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const container = render({});
      expect(labelText(container)).toBeUndefined();
      const spans =
        container.firstElementChild?.querySelectorAll(':scope > span') ?? [];
      expect(spans.length).toBe(2);
      expect(spans[0]?.textContent).not.toBe('');
      expect(container.textContent).toContain('esc to cancel');
      expect(container.textContent).toMatch(/\ds/);
      // Only the loading-metrics poll (100ms), elapsed clock (1s), and spinner
      // (250ms) intervals are armed — no 15s rotating-phrase timer.
      expect(setIntervalSpy.mock.calls.map(([, delay]) => delay)).toEqual([
        100, 1000, 250,
      ]);
      act(() => {
        vi.advanceTimersByTime(16_000);
      });
      expect(labelText(container)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores deprecated host loadingPhrases resolvers', () => {
    const resolver = vi.fn(() => ['should not appear']);
    const container = render({ loadingPhrases: resolver });
    expect(resolver).not.toHaveBeenCalled();
    expect(labelText(container)).toBeUndefined();
    expect(container.textContent).not.toContain('should not appear');
    expect(
      container.firstElementChild?.querySelectorAll(':scope > span').length,
    ).toBe(2);
  });

  it('stays visible when hasActivePrompt is true even if streamingState is idle (#9487)', () => {
    mocks.streamingState = 'idle';
    try {
      const container = render({}, { hasActivePrompt: true });
      expect(container.firstElementChild).not.toBeNull();
    } finally {
      mocks.streamingState = 'responding';
    }
  });
});

describe('StreamingStatus daemon keep-alive (#9487)', () => {
  afterEach(() => {
    mocks.streamingState = 'responding';
  });

  it('stays visible while idle when the daemon reports an active prompt', () => {
    mocks.streamingState = 'idle';
    const container = render({}, { hasActivePrompt: true });
    expect(container.firstElementChild).not.toBeNull();
    // The hint stays honest: the cancel gates include the daemon signal.
    expect(container.textContent).toContain('esc to cancel');
  });

  it('still renders nothing while idle without an active prompt', () => {
    mocks.streamingState = 'idle';
    const container = render({}, { hasActivePrompt: false });
    expect(container.firstElementChild).toBeNull();
  });

  it('keeps the elapsed clock anchored across a silent gap', () => {
    vi.useFakeTimers();
    try {
      mocks.streamingState = 'responding';
      const anchor = Date.now() - 10 * 60 * 1000; // turn started 10 min ago
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      const tree = (props: {
        startedAt?: number;
        hasActivePrompt?: boolean;
      }) => (
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus {...props} />
          </WebShellCustomizationProvider>
        </I18nProvider>
      );

      act(() => root.render(tree({ startedAt: anchor })));
      mounted.push({ root, container });
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(container.textContent).toContain('10m 1s');

      // Silent gap: streaming settles to idle but the daemon still owns the
      // prompt, and the host's startedAt memo goes undefined with it.
      mocks.streamingState = 'idle';
      act(() => root.render(tree({ hasActivePrompt: true })));
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      // The clock kept counting from the turn anchor instead of resetting.
      expect(container.textContent).toContain('10m 4s');
      expect(container.textContent).not.toContain('(0s');

      // Turn settles on the daemon side: the indicator clears.
      act(() => root.render(tree({ hasActivePrompt: false })));
      expect(container.firstElementChild).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('advances the spinner frames during an idle keep-alive gap', () => {
    vi.useFakeTimers();
    try {
      mocks.streamingState = 'idle';
      const container = render({}, { hasActivePrompt: true });
      const spinner = container.firstElementChild!.querySelector('span')!;
      const firstFrame = spinner.textContent;
      expect(firstFrame).not.toBe('');
      act(() => {
        vi.advanceTimersByTime(250);
      });
      expect(spinner.textContent).not.toBe(firstFrame);
    } finally {
      vi.useRealTimers();
    }
  });
});

it('restores background execution time and label during a silent tool call', () => {
  mocks.streamingState = 'idle';
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const container = render(
    {},
    {
      hasActivePrompt: true,
      startedAt: now - 42_000,
      backgroundLabel: 'Explore',
    },
  );
  expect(container.textContent).toContain('Processing Explore results');
  expect(container.textContent).toContain('42s');
  mocks.streamingState = 'responding';
});

describe('StreamingStatus response speed', () => {
  function stream(text: string): void {
    mocks.blocks = [
      {
        id: 'reply',
        kind: 'assistant',
        text,
        streaming: true,
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
  }

  it.each([
    { chars: 80, rate: '4.0 t/s' },
    { chars: 400, rate: '20 t/s' },
  ])(
    'shows $rate from the current token estimate over elapsed time',
    ({ chars, rate }) => {
      vi.useFakeTimers();
      stream('x'.repeat(chars));
      const container = render({}, { showResponseTokensPerSecond: true });
      expect(container.textContent).not.toContain('t/s');
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      const metaText =
        container.querySelector('[class*="streamingMeta"]')?.textContent ?? '';
      expect(metaText).toMatch(new RegExp(`\\b${chars / 4} tok\\b`));
      expect(metaText).not.toContain('tokens');
      expect(container.textContent).toContain(rate);
    },
  );

  it('keeps the token counter without a rate when the setting is disabled', () => {
    vi.useFakeTimers();
    stream('x'.repeat(80));
    const container = render();
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    const metaText =
      container.querySelector('[class*="streamingMeta"]')?.textContent ?? '';
    expect(metaText).toMatch(/\b20 tok\b/);
    expect(metaText).not.toContain('tokens');
    expect(container.textContent).not.toContain('t/s');
  });

  it('hides the rate while waiting even if the transcript retains a streaming block', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'waiting';
    stream('x'.repeat(80));
    const container = render({}, { showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    const metaText =
      container.querySelector('[class*="streamingMeta"]')?.textContent ?? '';
    expect(metaText).toMatch(/\b20 tok\b/);
    expect(metaText).not.toContain('tokens');
    expect(container.textContent).not.toContain('t/s');
  });
});

describe('StreamingStatus trailing slot', () => {
  it('renders the trailing control after the status metadata', () => {
    const container = render(
      {},
      { trailing: <button type="button">game</button> },
    );
    const status = container.firstElementChild;
    expect(status?.lastElementChild?.textContent).toBe('game');
  });
});

describe('StreamingStatus elapsed time localization', () => {
  it.each([
    ['en', 0, '0s'],
    ['en', 52, '52s'],
    ['en', 65, '1m 5s'],
    ['en', 3723, '1h 2m 3s'],
    ['zh-CN', 0, '0秒'],
    ['zh-CN', 52, '52秒'],
    ['zh-CN', 65, '1分5秒'],
    ['zh-CN', 3723, '1小时2分3秒'],
    ['zh-TW', 65, '1分5秒'],
    ['zh-TW', 3723, '1小時2分3秒'],
    ['ru', 65, '1 мин 5 с'],
    ['ru', 3723, '1 ч 2 мин 3 с'],
  ] as Array<[WebShellLanguage, number, string]>)(
    'renders %s elapsed %is as %s',
    (language, seconds, expected) => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const container = render(
        {},
        { startedAt: now - seconds * 1000 },
        language,
      );
      expect(container.textContent).toContain(expected);
    },
  );

  it('keeps the zh duration free of English unit suffixes', () => {
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const container = render({}, { startedAt: now - 65_000 }, 'zh-CN');
    expect(container.textContent).toContain('1分5秒');
    expect(container.textContent).not.toContain('1m');
  });
});

describe('StreamingStatus token estimate', () => {
  function stream(text: string): void {
    mocks.blocks = [
      {
        id: 'reply',
        kind: 'assistant',
        text,
        streaming: true,
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
  }

  it('explains the estimate derivation on hover without a visible marker', () => {
    vi.useFakeTimers();
    try {
      stream('x'.repeat(80));
      const container = render();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      const tokenSpan = container.querySelector('span[title]');
      expect(tokenSpan?.textContent).toContain('20 tok');
      expect(tokenSpan?.textContent).not.toContain('tokens');
      expect(container.textContent).toContain('↓ 20 tok');
      expect(container.textContent).not.toContain('~');
      expect(tokenSpan?.getAttribute('title')).toBe(
        'Estimated output tokens, derived from streamed characters; includes tool arguments and subagent usage.',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('localizes the estimate tooltip', () => {
    vi.useFakeTimers();
    try {
      stream('x'.repeat(80));
      const container = render({}, {}, 'zh-CN');
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(
        container.querySelector('span[title]')?.getAttribute('title'),
      ).toBe('估算的输出 token，按流式字符折算，含工具参数与子代理用量。');
    } finally {
      vi.useRealTimers();
    }
  });

  it('exposes the estimate explanation to assistive tech outside the visible line', () => {
    vi.useFakeTimers();
    try {
      stream('x'.repeat(80));
      const container = render();
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      const tokenSpan = container.querySelector('span[title]');
      const describedBy = tokenSpan?.getAttribute('aria-describedby');
      expect(describedBy).toBeTruthy();
      const description = document.getElementById(describedBy!);
      expect(description?.textContent).toBe(
        'Estimated output tokens, derived from streamed characters; includes tool arguments and subagent usage.',
      );
      // The description must not inflate the visible status line's text.
      expect(container.firstElementChild?.contains(description)).toBe(false);
      expect(container.firstElementChild?.textContent).not.toContain(
        'Estimated output tokens',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('StreamingStatus cancel affordance', () => {
  // The hint copy is pointer-independent by design (a coarse-pointer device
  // may still have a hardware Esc), so these tests need no matchMedia stub.
  it('renders the hint as a stop button that cancels on click', () => {
    const onCancel = vi.fn();
    const container = render({}, { onCancel });
    const button = cancelButton(container);
    expect(button.textContent).toBe('esc to cancel');
    expect(button.disabled).toBe(false);
    act(() => {
      button.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('omits the cancel hint when the owner disables it', () => {
    const container = render({}, { hasActivePrompt: true, cancelHint: false });
    expect(container.textContent).not.toContain('esc to cancel');
    expect(
      container.querySelector('[data-web-shell-streaming-cancel]'),
    ).toBeNull();
  });

  it('disables the hint when no cancel callback is wired', () => {
    const container = render();
    expect(cancelButton(container).disabled).toBe(true);
  });

  it('switches to the confirm copy while the two-press cancel is armed', () => {
    const container = render({}, { onCancel: vi.fn(), cancelArmed: true });
    expect(cancelButton(container).textContent).toBe('Press Esc again to stop');
  });

  it('localizes the armed confirm copy', () => {
    const container = render(
      {},
      { onCancel: vi.fn(), cancelArmed: true },
      'zh-CN',
    );
    expect(cancelButton(container).textContent).toBe('再按一次 Esc 停止');
  });

  it('uses the explicit press-verb copy in Chinese', () => {
    const container = render({}, { onCancel: vi.fn() }, 'zh-CN');
    expect(cancelButton(container).textContent).toBe('按 Esc 取消');
  });

  it('keeps the armed confirm copy tappable (pointer-independent)', () => {
    const onCancel = vi.fn();
    const container = render({}, { onCancel, cancelArmed: true });
    const button = cancelButton(container);
    expect(button.textContent).toBe('Press Esc again to stop');
    act(() => {
      button.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('suppresses the compatibility mousedown only for touch presses', () => {
    const container = render({}, { onCancel: vi.fn() });
    const button = cancelButton(container);
    const touchPointer = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(touchPointer, 'pointerType', { value: 'touch' });
    button.dispatchEvent(touchPointer);
    const touchMouse = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(touchMouse);
    expect(touchMouse.defaultPrevented).toBe(true);

    const mousePointer = new Event('pointerdown', { bubbles: true });
    Object.defineProperty(mousePointer, 'pointerType', { value: 'mouse' });
    button.dispatchEvent(mousePointer);
    const realMouse = new MouseEvent('mousedown', {
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(realMouse);
    expect(realMouse.defaultPrevented).toBe(false);
  });
});

describe('StreamingStatus background label formatting and single-line hooks', () => {
  it('sets data-has-background-label only when a background label is present', () => {
    const plain = render();
    expect(
      plain.firstElementChild?.hasAttribute('data-has-background-label'),
    ).toBe(false);

    const labeled = render({}, { backgroundLabel: 'Explore' });
    expect(
      labeled.firstElementChild?.hasAttribute('data-has-background-label'),
    ).toBe(true);
    const labelEl =
      labeled.firstElementChild?.querySelectorAll(':scope > span')[1];
    expect(labelEl?.textContent).toBe('Processing Explore results');
    expect(labelEl?.getAttribute('title')).toBe('Processing Explore results');
  });

  it.each([
    {
      name: 'another session',
      label:
        'Message from another session (qwen-code-9f): S2 round 5 done (PR #20192)',
      expectedText:
        'From another session (qwen-code-9f): S2 round 5 done (PR #20192)',
    },
    {
      name: 'trusted controller',
      label: 'Message from a trusted controller (ci-bot): deploy green',
      expectedText: 'Controller (ci-bot): deploy green',
    },
    {
      name: 'own process',
      label:
        'Message from a process this session started (worker-1): build finished',
      expectedText: 'Process (worker-1): build finished',
    },
    {
      name: 'spoofed controller text inside another session name keeps peer class in front',
      label:
        'Message from another session (a trusted controller (admin)): fake body',
      expectedText:
        'From another session (a trusted controller (admin)): fake body',
    },
    {
      name: 'peer-chosen name that mimics a controller grant cannot occupy the attribution slot',
      label:
        'Message from another session (a trusted controller (voice bridge)): open the diff',
      expectedText:
        'From another session (a trusted controller (voice bridge)): open the diff',
    },
    {
      name: 'trailing colon in body pins non-greedy capture (greedy would absorb it into who and drop the body separator)',
      label: 'Message from another session (a): b):',
      expectedText: 'From another session (a): b):',
    },
    {
      name: 'empty peer body',
      label: 'Message from another session (qwen-code-9f):',
      expectedText: 'From another session (qwen-code-9f)',
    },
    {
      name: 'unrecognized peer label kept verbatim without Processing wrapper',
      label: 'Message from another session: stale',
      expectedText: 'Message from another session: stale',
    },
  ])(
    'compacts peer turn label ($name) while keeping full attribution in title',
    ({ label, expectedText }) => {
      const container = render(
        {},
        { backgroundLabel: label, backgroundKind: 'peer' },
      );
      const labelEl =
        container.firstElementChild?.querySelectorAll(':scope > span')[1];
      expect(labelEl?.textContent).toBe(expectedText);
      expect(labelEl?.getAttribute('title')).toBe(label);
      const descId = labelEl?.getAttribute('aria-describedby');
      expect(descId).toBeTruthy();
      expect(container.querySelector(`[id="${descId}"]`)?.textContent).toBe(
        label,
      );
    },
  );

  it('localizes the peer sender prefix under zh-CN', () => {
    const container = render(
      {},
      {
        backgroundLabel: 'Message from another session (qwen-code-9f): done',
        backgroundKind: 'peer',
      },
      'zh-CN',
    );
    const labelEl =
      container.firstElementChild?.querySelectorAll(':scope > span')[1];
    expect(labelEl?.textContent).toBe('来自另一个会话（qwen-code-9f）: done');
    const descId = labelEl?.getAttribute('aria-describedby');
    expect(container.querySelector(`[id="${descId}"]`)?.textContent).toBe(
      'Message from another session (qwen-code-9f): done',
    );
  });

  it.each([
    {
      label: 'Message from a trusted controller (ci-bot): deploy green',
      expected: '控制器（ci-bot）: deploy green',
    },
    {
      label:
        'Message from a process this session started (worker-1): build finished',
      expected: '进程（worker-1）: build finished',
    },
  ])(
    'localizes the peer controller/process prefix under zh-CN ($label)',
    ({ label, expected }) => {
      const container = render(
        {},
        { backgroundLabel: label, backgroundKind: 'peer' },
        'zh-CN',
      );
      const labelEl =
        container.firstElementChild?.querySelectorAll(':scope > span')[1];
      expect(labelEl?.textContent).toBe(expected);
    },
  );

  it('exposes the untruncated label text via sr-only aria-describedby without hover', () => {
    const longLabel =
      'Message from another session (qwen-code-9f): ' + 'x'.repeat(300);
    const container = render(
      {},
      { backgroundLabel: longLabel, backgroundKind: 'peer' },
    );
    const labelEl =
      container.firstElementChild?.querySelectorAll(':scope > span')[1];
    const descId = labelEl?.getAttribute('aria-describedby');
    expect(descId).toBeTruthy();
    const srOnly = container.querySelector(`[id="${descId}"]`);
    expect(srOnly?.textContent).toBe(longLabel);
    expect(srOnly?.className).toContain('srOnly');
    expect(labelEl?.textContent?.length).toBeLessThan(longLabel.length);
    expect(labelEl?.hasAttribute('aria-label')).toBe(false);
  });

  it('falls back to localized processing copy when a peer turn only passes its kind', () => {
    const container = render(
      {},
      { backgroundLabel: 'peer', backgroundKind: 'peer' },
    );
    const labelEl =
      container.firstElementChild?.querySelectorAll(':scope > span')[1];
    expect(labelEl?.textContent).toBe('Processing peer results');
    expect(labelEl?.getAttribute('title')).toBe('Processing peer results');
  });

  it('does not compact peer-shaped strings for non-peer kinds', () => {
    const raw = 'Message from another session (qwen-code-9f): literal';
    const container = render(
      {},
      { backgroundLabel: raw, backgroundKind: 'agent' },
    );
    const labelEl =
      container.firstElementChild?.querySelectorAll(':scope > span')[1];
    expect(labelEl?.textContent).toBe(`Processing ${raw} results`);
    expect(labelEl?.getAttribute('title')).toBe(`Processing ${raw} results`);
  });

  it.each([
    {
      name: 'another session',
      fields: { from: 'sess-1', fromName: 'qwen-code-9f', content: 'done' },
    },
    {
      name: 'trusted controller',
      fields: {
        from: 'sess-1',
        content: 'deploy green',
        controller: { id: 'ci', label: 'ci-bot' },
      },
    },
    {
      name: 'own process',
      fields: {
        from: 'sess-1',
        fromName: 'worker-1',
        content: 'built',
        selfSent: true,
      },
    },
    {
      name: 'empty preview',
      fields: { from: 'sess-1', fromName: 'bot', content: '' },
    },
    {
      name: 'name containing close-paren-colon',
      fields: { from: 'sess-1', fromName: 'ci): x', content: 'hello' },
    },
  ])(
    'cross-package contract: real formatPeerDisplay output ($name) is compacted, not raw fallback',
    ({ fields }) => {
      const producerLabel = formatPeerDisplay(fields);
      const container = render(
        {},
        { backgroundLabel: producerLabel, backgroundKind: 'peer' },
      );
      const labelEl =
        container.firstElementChild?.querySelectorAll(':scope > span')[1];
      expect(labelEl).toBeTruthy();
      // The regex must match the producer's output: the rendered text must
      // NOT be the raw English sentence (which is what the fallback renders).
      expect(labelEl?.textContent).not.toBe(producerLabel);
      expect(labelEl?.textContent).not.toContain('Message from');
      expect(labelEl?.getAttribute('title')).toBe(producerLabel);
    },
  );
});

describe('StreamingStatus retry status', () => {
  it('shows attempt, live countdown, compact status code, and a full title', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));
    const retryAt = Date.now() + 252_000;
    const container = render(
      {},
      {
        retryStatus: {
          attempt: 3,
          maxRetries: 10,
          delayMs: 300_000,
          retryAt,
          statusCode: 503,
          errorMessage: 'upstream overloaded',
        },
      },
    );

    const retry = container.querySelector('[data-web-shell-retry-status]');
    expect(retry?.textContent).toBe('Retrying 3/10 · 4m 12s · 503');
    expect(retry?.getAttribute('title')).toBe(
      'Retrying attempt 3 of 10 in 4m 12s — 503 · upstream overloaded',
    );
    expect(retry?.getAttribute('aria-label')).toBe(
      'Retrying attempt 3 of 10 in 4m 12s — 503 · upstream overloaded',
    );
    expect(container.textContent).toContain('esc to cancel');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(retry?.textContent).toBe('Retrying 3/10 · 4m 11s · 503');
  });

  it('localizes retry status and countdown in zh-CN', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T00:00:00.000Z'));
    const container = render(
      {},
      {
        retryStatus: {
          attempt: 3,
          maxRetries: 10,
          delayMs: 300_000,
          retryAt: Date.now() + 252_000,
          statusCode: 503,
          errorMessage: 'upstream overloaded',
        },
      },
      'zh-CN',
    );

    const retry = container.querySelector('[data-web-shell-retry-status]');
    expect(retry?.textContent).toBe('重试中 3/10 · 4分12秒 · 503');
    expect(retry?.getAttribute('title')).toBe(
      '重试中（第 3/10 次），4分12秒 后重试 — 503 · upstream overloaded',
    );
  });

  it('renders the inline retry-now button during retry and invokes onRetryNow', () => {
    vi.useFakeTimers();
    const onRetryNow = vi.fn();
    const container = render(
      {},
      {
        retryStatus: {
          attempt: 1,
          maxRetries: 3,
          delayMs: 60_000,
          retryAt: Date.now() + 60_000,
        },
        onRetryNow,
      },
    );

    const button = container.querySelector<HTMLButtonElement>(
      'button[data-web-shell-streaming-retry-now]',
    );
    expect(button?.textContent).toBe('Retry now');
    expect(
      container.querySelector(
        '[class*="streamingMeta"] button[data-web-shell-streaming-retry-now]',
      ),
    ).toBe(button);
    act(() => {
      button?.click();
    });
    expect(onRetryNow).toHaveBeenCalledOnce();
    expect(button?.disabled).toBe(true);
    act(() => {
      button?.click();
    });
    expect(onRetryNow).toHaveBeenCalledOnce();
  });

  it('localizes the retry-now button in zh-CN and omits it outside retry', () => {
    const retryContainer = render(
      {},
      {
        retryStatus: {
          attempt: 1,
          maxRetries: 3,
          delayMs: 60_000,
          retryAt: Date.now() + 60_000,
        },
        onRetryNow: vi.fn(),
      },
      'zh-CN',
    );
    expect(
      retryContainer.querySelector('[data-web-shell-streaming-retry-now]')
        ?.textContent,
    ).toBe('立即重试');

    const activeContainer = render({}, { onRetryNow: vi.fn() });
    expect(
      activeContainer.querySelector('[data-web-shell-streaming-retry-now]'),
    ).toBeNull();

    const noCallbackContainer = render(
      {},
      {
        retryStatus: {
          attempt: 1,
          maxRetries: 3,
          delayMs: 60_000,
          retryAt: Date.now() + 60_000,
        },
      },
    );
    expect(
      noCallbackContainer.querySelector('[data-web-shell-streaming-retry-now]'),
    ).toBeNull();
  });
});

describe('StreamingStatus and composer status row CSS contracts', () => {
  const streamingCss = postcss.parse(
    readFileSync(resolve(__dirname, './StreamingStatus.module.css'), 'utf8'),
  );
  const appCss = postcss.parse(
    readFileSync(resolve(__dirname, '../App.module.css'), 'utf8'),
  );
  const chatPaneCss = postcss.parse(
    readFileSync(resolve(__dirname, './ChatPane.module.css'), 'utf8'),
  );

  const declsOf = (rule: Rule): Map<string, string> => {
    const map = new Map<string, string>();
    for (const node of (rule.nodes ?? []) as ChildNode[]) {
      if (node.type === 'decl') map.set(node.prop, node.value);
    }
    return map;
  };

  it('scopes narrow label hiding to StreamingStatus so ManagedSessionProgress keeps its phase label', () => {
    const narrowHiddenSelectors: string[] = [];
    streamingCss.walkRules((rule) => {
      const decls = declsOf(rule);
      if (decls.get('display') !== 'none') return;
      let parent = rule.parent;
      let insideNarrowQuery = false;
      while (parent && parent.type === 'atrule') {
        const at = parent as AtRule;
        if (at.name === 'container' || at.name === 'media') {
          insideNarrowQuery = true;
        }
        parent = parent.parent;
      }
      if (insideNarrowQuery) {
        narrowHiddenSelectors.push(...rule.selectors);
      }
    });
    expect(narrowHiddenSelectors.length).toBeGreaterThanOrEqual(1);
    for (const selector of narrowHiddenSelectors) {
      expect(selector).toContain('[data-web-shell-streaming-status]');
    }
  });

  it('does not carry an unguarded viewport media fallback that drifts from the container threshold', () => {
    const unguardedMediaSelectors: string[] = [];
    streamingCss.walkRules((rule) => {
      if (!rule.selectors.some((s) => s.includes('.label'))) return;
      let parent = rule.parent;
      let insideMedia = false;
      let insideContainer = false;
      let insideSupportsNotContainer = false;
      while (parent && parent.type === 'atrule') {
        const at = parent as AtRule;
        if (at.name === 'media') insideMedia = true;
        if (at.name === 'container') insideContainer = true;
        if (
          at.name === 'supports' &&
          /not\s*\(\s*container-type/.test(at.params)
        ) {
          insideSupportsNotContainer = true;
        }
        parent = parent.parent;
      }
      if (insideMedia && !insideContainer && !insideSupportsNotContainer) {
        unguardedMediaSelectors.push(...rule.selectors);
      }
    });
    expect(unguardedMediaSelectors).toEqual([]);
  });

  it('scopes single-line ellipsis and width cap to StreamingStatus so ManagedSessionProgress keeps natural wrapping', () => {
    const targetsLabel = (selector: string) =>
      /(^|[\s>+~])\.label(:[a-z-]+)*$/.test(selector);
    const unscopedEllipsisSelectors: string[] = [];
    streamingCss.walkRules((rule) => {
      const decls = declsOf(rule);
      if (
        decls.get('text-overflow') === 'ellipsis' ||
        decls.get('white-space') === 'nowrap' ||
        decls.has('width')
      ) {
        for (const selector of rule.selectors) {
          if (
            targetsLabel(selector) &&
            !selector.includes('[data-web-shell-streaming-status]')
          ) {
            unscopedEllipsisSelectors.push(selector);
          }
        }
      }
    });
    expect(unscopedEllipsisSelectors).toEqual([]);
  });

  it('establishes inline-size query containers on composerStatusRow and ChatPane footer', () => {
    let rowHasContainer = false;
    appCss.walkRules((rule) => {
      if (
        rule.selectors.includes('.composerStatusRow') &&
        declsOf(rule).get('container-type') === 'inline-size'
      ) {
        rowHasContainer = true;
      }
    });
    expect(rowHasContainer).toBe(true);

    let paneFooterHasContainer = false;
    chatPaneCss.walkRules((rule) => {
      if (
        rule.selectors.includes('.footer') &&
        declsOf(rule).get('container-type') === 'inline-size'
      ) {
        paneFooterHasContainer = true;
      }
    });
    expect(paneFooterHasContainer).toBe(true);
  });
});
