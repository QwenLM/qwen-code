// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { I18nProvider, type WebShellLanguage } from '../../i18n';
import {
  ManagedTurnTraceList,
  formatComponentTimingMs,
} from './ManagedTurnTraceList';
import type { ManagedComponentTurnTrace } from './managed-component-timings-types';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted) {
    act(() => root.unmount());
    container.remove();
  }
  mounted.length = 0;
  vi.useRealTimers();
});

function renderList(
  turns: ManagedComponentTurnTrace[],
  options: {
    language?: WebShellLanguage;
    copyText?: (text: string) => Promise<void>;
  } = {},
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  act(() => {
    root.render(
      <I18nProvider language={options.language ?? 'en'}>
        <ManagedTurnTraceList turns={turns} copyText={options.copyText} />
      </I18nProvider>,
    );
  });
  return container;
}

describe('ManagedTurnTraceList', () => {
  it('formats timing durations safely including zero, sub-millisecond, and abnormal values', () => {
    expect(formatComponentTimingMs(0)).toBe('0ms');
    expect(formatComponentTimingMs(-10)).toBe('0ms');
    expect(formatComponentTimingMs(Number.NaN)).toBe('0ms');
    expect(formatComponentTimingMs(Number.POSITIVE_INFINITY)).toBe('0ms');
    expect(formatComponentTimingMs(1e308)).toBe('0ms');
    expect(formatComponentTimingMs(0.45)).toBe('0.5ms');
    expect(formatComponentTimingMs(250)).toBe('250ms');
    expect(formatComponentTimingMs(999.6)).toBe('1.0s');
    expect(formatComponentTimingMs(1500)).toBe('1.5s');
  });

  it('renders turns with status, duration, safe trace link, and rejects malicious traceUrl schemes', () => {
    const container = renderList([
      {
        turnId: 'turn-ok',
        status: 'completed',
        createdAt: 1_700_000_000_000,
        completedAt: 1_700_000_001_500,
        traceId: 'trace-safe-1',
        traceUrl: 'https://trace.example.test/t/trace-safe-1',
      },
      {
        turnId: 'turn-running',
        status: 'running',
        createdAt: 1_700_000_002_000,
        completedAt: null,
        traceId: 'trace-xss',
        traceUrl: 'javascript:alert(1)',
      },
      {
        turnId: 'turn-bad-time',
        status: 'failed',
        createdAt: 1_700_000_005_000,
        completedAt: 1_700_000_001_000,
        traceId: 'trace-data',
        traceUrl: 'data:text/html,<script>alert(1)</script>',
      },
    ]);

    const okRow = container.querySelector(
      '[data-testid="turn-trace-row-turn-ok"]',
    )!;
    expect(okRow.textContent).toContain('turn-ok');
    expect(okRow.textContent).toContain('Completed');
    expect(okRow.textContent).toContain('1.5s');
    const safeLink = okRow.querySelector('a');
    expect(safeLink).not.toBeNull();
    expect(safeLink?.getAttribute('href')).toBe(
      'https://trace.example.test/t/trace-safe-1',
    );
    expect(safeLink?.getAttribute('target')).toBe('_blank');
    expect(safeLink?.getAttribute('rel')).toBe('noopener noreferrer');

    const runningRow = container.querySelector(
      '[data-testid="turn-trace-row-turn-running"]',
    )!;
    expect(runningRow.textContent).toContain('In progress');
    expect(runningRow.querySelector('a')).toBeNull();

    const badTimeRow = container.querySelector(
      '[data-testid="turn-trace-row-turn-bad-time"]',
    )!;
    expect(badTimeRow.textContent).toContain('—');
    expect(badTimeRow.querySelector('a')).toBeNull();

    expect(container.innerHTML).not.toContain('javascript:');
    expect(container.innerHTML).not.toContain('data:text/html');
  });

  it('copies traceId and reports copied state, and handles clipboard errors without throwing', async () => {
    const copyText = vi
      .fn<(text: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Clipboard unavailable'));

    const container = renderList(
      [
        {
          turnId: 'turn-1',
          status: 'completed',
          createdAt: 1_000,
          completedAt: 1_250,
          traceId: 'trace-copy-1',
          traceUrl: null,
        },
      ],
      { copyText },
    );

    const button = container.querySelector('button')!;
    await act(async () => {
      button.click();
    });
    expect(copyText).toHaveBeenCalledWith('trace-copy-1');
    expect(button.getAttribute('data-copy-state')).toBe('copied');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Copied',
    );

    await act(async () => {
      button.click();
    });
    expect(button.getAttribute('data-copy-state')).toBe('failed');
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      'Copy failed',
    );
  });

  it('ignores a stale clipboard rejection after a newer copy succeeds', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    let resolveSecond!: () => void;
    const copyText = vi
      .fn<(text: string) => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const container = renderList(
      [
        {
          turnId: 'turn-1',
          status: 'completed',
          createdAt: 1_000,
          completedAt: 1_200,
          traceId: 'trace-1',
          traceUrl: null,
        },
        {
          turnId: 'turn-2',
          status: 'completed',
          createdAt: 2_000,
          completedAt: 2_200,
          traceId: 'trace-2',
          traceUrl: null,
        },
      ],
      { copyText },
    );

    const buttons = container.querySelectorAll('button');
    await act(async () => {
      buttons[0]!.click();
      buttons[1]!.click();
    });
    await act(async () => {
      resolveSecond();
    });
    expect(buttons[1]!.getAttribute('data-copy-state')).toBe('copied');

    await act(async () => {
      rejectFirst(new Error('late failure'));
    });
    expect(buttons[1]!.getAttribute('data-copy-state')).toBe('copied');
    expect(buttons[0]!.getAttribute('data-copy-state')).toBeNull();
  });

  it('renders empty state and localized Chinese (including ACCEPTED/CANCELLING) and Arabic text', () => {
    const emptyZh = renderList([], { language: 'zh-CN' });
    expect(emptyZh.querySelector('h4')?.textContent).toBe('最近 Turn 与 Trace');
    expect(emptyZh.textContent).toContain('暂无最近 Turn 记录');

    const activeZh = renderList(
      [
        {
          turnId: 'turn-accepted',
          status: 'ACCEPTED',
          createdAt: 1_000,
          completedAt: null,
          traceId: null,
          traceUrl: null,
        },
        {
          turnId: 'turn-cancelling',
          status: 'CANCELLING',
          createdAt: 2_000,
          completedAt: null,
          traceId: null,
          traceUrl: null,
        },
      ],
      { language: 'zh-CN' },
    );
    const acceptedRow = activeZh.querySelector(
      '[data-testid="turn-trace-row-turn-accepted"]',
    )!;
    expect(acceptedRow.textContent).toContain('已受理');
    expect(acceptedRow.textContent).toContain('进行中');
    expect(acceptedRow.querySelector('[data-tone="running"]')).not.toBeNull();

    const cancellingRow = activeZh.querySelector(
      '[data-testid="turn-trace-row-turn-cancelling"]',
    )!;
    expect(cancellingRow.textContent).toContain('取消中');
    expect(cancellingRow.textContent).toContain('进行中');
    expect(cancellingRow.querySelector('[data-tone="running"]')).not.toBeNull();

    const ar = renderList(
      [
        {
          turnId: 'turn-ar',
          status: 'completed',
          createdAt: 1_000,
          completedAt: 1_300,
          traceId: 'trace-ar',
          traceUrl: 'https://trace.example.test/ar',
        },
      ],
      { language: 'ar' },
    );
    expect(ar.textContent).toContain('الجولات والتتبّعات الأخيرة');
    expect(ar.textContent).toContain('مكتمل');
    expect(ar.textContent).toContain('فتح التتبّع');
  });
});
