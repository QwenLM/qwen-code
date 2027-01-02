// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import type { DaemonTranscriptBlock } from '@qwen-code/sdk/daemon';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { WebShellCustomizationProvider } from '../customization';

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
  props: {
    showResponseTokensPerSecond?: boolean;
    hasActivePrompt?: boolean;
    startedAt?: number;
  },
  language: Parameters<typeof I18nProvider>[0]['language'] = 'en',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellCustomizationProvider value={{}}>
          <StreamingStatus {...props} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

function renderLive(initial: {
  hasActivePrompt?: boolean;
  startedAt?: number;
}): {
  container: HTMLElement;
  rerender: (props: { hasActivePrompt?: boolean; startedAt?: number }) => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  const rerender = (props: {
    hasActivePrompt?: boolean;
    startedAt?: number;
  }) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus showResponseTokensPerSecond {...props} />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
  };
  rerender(initial);
  return { container, rerender };
}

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

const metaText = (container: HTMLElement) =>
  container.querySelector('[class*="streamingMeta"]')?.textContent ?? '';

describe('StreamingStatus response speed', () => {
  it('counts streaming thought blocks and uses CJK-aware token estimation', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'thinking';
    mocks.blocks = [
      {
        kind: 'thought',
        id: 't1',
        text: '你好世界'.repeat(50), // 200 CJK chars => 300 estimated tokens
        streaming: true,
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    expect(metaText(container)).toMatch(/\b300 tok\b/);
    // Thought tokens stay in the estimate but never enter the response rate.
    expect(metaText(container)).not.toContain('tok/s');
  });

  it('keeps the end-of-turn rate on the answer phase in a thought then answer turn', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'thinking';
    mocks.blocks = [
      {
        kind: 'thought',
        id: 't1',
        text: 'x'.repeat(2400), // 600 tokens of thought over 10s (60 tok/s)
        streaming: true,
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(metaText(container)).not.toContain('tok/s');

    // Answer streams 200 tokens over 4s (50 tok/s): the end-of-turn rate must
    // remain the answer's 50 tok/s, not (thought + answer) / 4s = 200 tok/s or
    // (thought + answer) / 14s = 57 tok/s.
    mocks.streamingState = 'responding';
    mocks.blocks = [
      { ...mocks.blocks[0]!, streaming: false } as DaemonTranscriptBlock,
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(800),
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    act(() => {
      mounted[mounted.length - 1]!.root.render(
        <I18nProvider language="en">
          <WebShellCustomizationProvider value={{}}>
            <StreamingStatus showResponseTokensPerSecond />
          </WebShellCustomizationProvider>
        </I18nProvider>,
      );
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(metaText(container)).toMatch(/\b800 tok\b/);
    expect(metaText(container)).toContain('50 tok/s');
  });

  it('keeps a turn average when mounting mid-answer instead of tokens since mount', () => {
    vi.useFakeTimers();
    const now = 100_000;
    vi.setSystemTime(now);
    stream('x'.repeat(1600)); // 400 tokens
    const container = render({
      showResponseTokensPerSecond: true,
      startedAt: now - 4000,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    // 400 tokens over 4s before mount + 0.5s observed = 4.5s => 89 tok/s, not
    // 400 / 0.5s = 800 tok/s.
    expect(metaText(container)).toContain('89 tok/s');
    expect(metaText(container)).not.toContain('800 tok/s');
  });

  it('waits for 500ms of active receiving before showing a live rate', () => {
    vi.useFakeTimers();
    stream('x'.repeat(80)); // 20 tokens
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(container.textContent).not.toContain('tok/s');
    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(metaText(container)).toContain('40 tok/s');
  });

  it('rounds the 9.96 tok/s boundary through the shared speed formatter', () => {
    vi.useFakeTimers();
    const now = 100_000;
    vi.setSystemTime(now);
    stream('x'.repeat(200)); // 50 tokens
    const container = render({
      showResponseTokensPerSecond: true,
      startedAt: now - 4520,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(metaText(container)).toContain('10 tok/s');
    expect(metaText(container)).not.toContain('10.0 tok/s');
  });

  it('localizes the streaming rate unit', () => {
    vi.useFakeTimers();
    stream('x'.repeat(80)); // 20 tokens over 0.5s => 40
    const container = render({ showResponseTokensPerSecond: true }, 'ru');
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(metaText(container)).toContain('40 ток/с');
    expect(metaText(container)).not.toContain('tok/s');
  });

  it('omits the rate when no assistant tokens have arrived', () => {
    vi.useFakeTimers();
    stream('');
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(container.textContent).not.toContain('tok/s');
  });

  it('resets the receiving clock after the turn goes idle before a retry', () => {
    vi.useFakeTimers();
    stream('x'.repeat(800)); // 200 tokens
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const rerender = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus showResponseTokensPerSecond />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    rerender();
    // Turn 1 lasts 10 seconds at 20 tok/s.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(metaText(container)).toContain('20 tok/s');

    mocks.blocks = [
      { ...mocks.blocks[0]!, streaming: false } as DaemonTranscriptBlock,
    ];
    mocks.streamingState = 'idle';
    rerender();
    mocks.blocks = [
      {
        kind: 'assistant',
        id: 'retry',
        text: 'x'.repeat(800), // 200 tokens over 1s => 200 tok/s
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    mocks.streamingState = 'responding';
    rerender();
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(metaText(container)).toContain('200 tok/s');
  });

  it('does not cap live rate at 125 tok/s for fast streams', () => {
    vi.useFakeTimers();
    stream('x'.repeat(4000)); // 1000 tokens over 4s => 250 tok/s
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(metaText(container)).toContain('250 tok/s');
  });

  it('catches up the displayed token counter proportionally for a large gap', () => {
    vi.useFakeTimers();
    stream('x'.repeat(4000)); // 1000 tokens
    const container = render({ showResponseTokensPerSecond: true });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    // gap 4000 chars * 0.35 = 1400 chars = 350 tokens on the first tick,
    // not the old fixed 50-char ceiling (13 tokens).
    expect(metaText(container)).toMatch(/\b350 tok\b/);
  });

  it('refreshes cached block weights on same-length replacement and append', () => {
    vi.useFakeTimers();
    stream('x'.repeat(80)); // 20 tokens
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const rerender = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus showResponseTokensPerSecond />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    rerender();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(metaText(container)).toMatch(/\b20 tok\b/);

    // Same length, different updatedAt: must re-weigh CJK (80 * 1.5 = 120 tok).
    stream('你'.repeat(80));
    mocks.blocks = [
      { ...mocks.blocks[0]!, updatedAt: 2 } as DaemonTranscriptBlock,
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(metaText(container)).toMatch(/\b120 tok\b/);

    // Append-only growth: +80 ASCII chars => +20 tokens (140 total).
    mocks.blocks = [
      {
        ...mocks.blocks[0]!,
        text: '你'.repeat(80) + 'x'.repeat(80),
        updatedAt: 3,
      } as DaemonTranscriptBlock,
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(metaText(container)).toMatch(/\b140 tok\b/);
  });

  it('excludes tool-wait pauses from the live rate denominator across a turn', () => {
    vi.useFakeTimers();
    // Production reports `responding` while a tool block is running.
    mocks.streamingState = 'responding';
    mocks.blocks = [
      {
        kind: 'tool',
        id: 'tool-1',
        toolCallId: 'tool-1',
        title: 'run_shell_command',
        status: 'in_progress',
        preview: { kind: 'text', text: '' },
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const rerender = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus showResponseTokensPerSecond hasActivePrompt />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    rerender();

    // 60 seconds spent running a tool before any assistant text arrives.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(container.textContent).not.toContain('tok/s');

    // First streaming segment: 800 ASCII chars (200 tokens) over 2 seconds => 100 tok/s.
    mocks.streamingState = 'responding';
    mocks.blocks = [
      ...mocks.blocks,
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(800),
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(metaText(container)).toContain('100 tok/s');

    // Another 30s tool execution pause (hasActivePrompt keeps the turn alive).
    mocks.streamingState = 'idle';
    mocks.blocks = [
      mocks.blocks[0]!,
      { ...mocks.blocks[1]!, streaming: false } as DaemonTranscriptBlock,
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(container.textContent).not.toContain('tok/s');

    // Second streaming segment: +1200 ASCII chars (+300 tokens => 500 total) over 3 seconds => 500 / 5s = 100 tok/s.
    mocks.streamingState = 'responding';
    mocks.blocks = [
      ...mocks.blocks,
      {
        kind: 'assistant',
        id: 'a2',
        text: 'x'.repeat(1200),
        streaming: true,
        createdAt: 3,
        updatedAt: 3,
        clientReceivedAt: 3,
      },
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(3_000);
    });
    expect(metaText(container)).toContain('100 tok/s');
  });

  it('resets active receiving time when a queued user turn begins without going idle', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'responding';
    mocks.blocks = [
      {
        kind: 'user',
        id: 'u1',
        text: 'turn 1',
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(800), // 200 tok
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const rerender = () => {
      act(() => {
        root.render(
          <I18nProvider language="en">
            <WebShellCustomizationProvider value={{}}>
              <StreamingStatus showResponseTokensPerSecond hasActivePrompt />
            </WebShellCustomizationProvider>
          </I18nProvider>,
        );
      });
    };
    rerender();
    // Turn 1 streams for 10 seconds at 20 tok/s.
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(metaText(container)).toContain('20 tok/s');

    // Queued Turn 2 starts back-to-back while hasActivePrompt stays true:
    // 1600 ASCII chars (400 tok) over 2 seconds => 200 tok/s (not 400 / 12s = 33 tok/s).
    mocks.blocks = [
      mocks.blocks[0]!,
      { ...mocks.blocks[1]!, streaming: false } as DaemonTranscriptBlock,
      {
        kind: 'user',
        id: 'u2',
        text: 'turn 2',
        createdAt: 3,
        updatedAt: 3,
        clientReceivedAt: 3,
      },
      {
        kind: 'assistant',
        id: 'a2',
        text: 'x'.repeat(1600),
        streaming: true,
        createdAt: 4,
        updatedAt: 4,
        clientReceivedAt: 4,
      },
    ];
    rerender();
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(metaText(container)).toContain('200 tok/s');
  });

  it.each([
    ['the original turn anchor', 100_000],
    ['a fresh local anchor', 124_000],
  ])(
    'keeps accumulated receiving time when startedAt drops during a silent tool gap and resumes with %s',
    (_label, resumedStartedAt) => {
      vi.useFakeTimers();
      vi.setSystemTime(100_000);
      mocks.streamingState = 'responding';
      mocks.blocks = [
        {
          kind: 'user',
          id: 'u1',
          text: 'turn 1',
          createdAt: 1,
          updatedAt: 1,
          clientReceivedAt: 1,
        },
        {
          kind: 'assistant',
          id: 'a1',
          text: 'x'.repeat(6400), // 1600 tok over 4s => 400 tok/s
          streaming: true,
          createdAt: 2,
          updatedAt: 2,
          clientReceivedAt: 2,
        },
      ];
      const { container, rerender } = renderLive({
        hasActivePrompt: true,
        startedAt: 100_000,
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(metaText(container)).toContain('400 tok/s');

      // Silent gap: streamingState goes idle while hasActivePrompt keeps the
      // turn alive, so the host drops startedAt to undefined.
      mocks.streamingState = 'idle';
      mocks.blocks = [
        mocks.blocks[0]!,
        { ...mocks.blocks[1]!, streaming: false } as DaemonTranscriptBlock,
      ];
      rerender({ hasActivePrompt: true, startedAt: undefined });
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      expect(container.textContent).not.toContain('tok/s');

      // Resume: 2400 total tok over 4s + 2s of receiving = 400 tok/s.
      mocks.streamingState = 'responding';
      mocks.blocks = [
        ...mocks.blocks,
        {
          kind: 'assistant',
          id: 'a2',
          text: 'x'.repeat(3200), // +800 tok
          streaming: true,
          createdAt: 3,
          updatedAt: 3,
          clientReceivedAt: 3,
        },
      ];
      rerender({ hasActivePrompt: true, startedAt: resumedStartedAt });
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(metaText(container)).toContain('400 tok/s');
    },
  );

  it('keeps accumulated receiving time when a retry replaces a defined startedAt mid-turn', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mocks.streamingState = 'responding';
    mocks.blocks = [
      {
        kind: 'user',
        id: 'u1',
        text: 'turn 1',
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(6400), // 1600 tok over 4s => 400 tok/s
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    const { container, rerender } = renderLive({
      hasActivePrompt: true,
      startedAt: 100_000,
    });
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(metaText(container)).toContain('400 tok/s');

    mocks.blocks = [
      ...mocks.blocks,
      {
        kind: 'assistant',
        id: 'a2',
        text: 'x'.repeat(1600), // +400 tok => 2000 total
        streaming: true,
        createdAt: 3,
        updatedAt: 3,
        clientReceivedAt: 3,
      },
    ];
    rerender({ hasActivePrompt: true, startedAt: 104_000 });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    // 2000 tok over 6s of receiving => 333 tok/s, not a reset to 0 or the
    // 104_000 anchor that would inflate it to 1000 tok/s.
    expect(metaText(container)).toContain('333 tok/s');
    expect(metaText(container)).not.toContain('1000 tok/s');
  });

  it('does not accrue receiving time while streamingState is not responding', () => {
    vi.useFakeTimers();
    mocks.streamingState = 'thinking';
    mocks.blocks = [
      {
        kind: 'user',
        id: 'u1',
        text: 'turn 1',
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(4000), // 1000 tok
        streaming: true,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    const { container, rerender } = renderLive({ hasActivePrompt: true });
    // While thinking, an assistant block still marked streaming must not
    // advance the receiving clock.
    act(() => {
      vi.advanceTimersByTime(5000);
    });
    mocks.streamingState = 'responding';
    rerender({ hasActivePrompt: true });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    // 1000 tok over 1s of responding => 1000 tok/s, not 1000 / 6s = 167 tok/s.
    expect(metaText(container)).toContain('1000 tok/s');
    expect(metaText(container)).not.toContain('167 tok/s');
  });

  it('seeds once from the first defined startedAt when mounting during a silent gap', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    mocks.streamingState = 'idle';
    mocks.blocks = [
      {
        kind: 'user',
        id: 'u1',
        text: 'turn 1',
        createdAt: 1,
        updatedAt: 1,
        clientReceivedAt: 1,
      },
      {
        kind: 'assistant',
        id: 'a1',
        text: 'x'.repeat(6400), // 1600 tok
        streaming: false,
        createdAt: 2,
        updatedAt: 2,
        clientReceivedAt: 2,
      },
    ];
    // Mount during a silent tool gap: hasActivePrompt keeps the turn active
    // while the host has no startedAt yet.
    const { container, rerender } = renderLive({
      hasActivePrompt: true,
      startedAt: undefined,
    });
    act(() => {
      vi.advanceTimersByTime(20_000);
    });

    mocks.streamingState = 'responding';
    mocks.blocks = [
      ...mocks.blocks,
      {
        kind: 'assistant',
        id: 'a2',
        text: 'x'.repeat(3200), // +800 tok => 2400 total
        streaming: true,
        createdAt: 3,
        updatedAt: 3,
        clientReceivedAt: 3,
      },
    ];
    // Resume with the turn anchor: 22s since turn start at resume + 2s of
    // receiving = 24s, so 2400 tok / 24s = 100 tok/s (not tokens / 2s = 1200).
    rerender({ hasActivePrompt: true, startedAt: 98_000 });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(metaText(container)).toContain('100 tok/s');
    expect(metaText(container)).not.toContain('1200 tok/s');
  });
});
