// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DaemonStatusReport } from '@qwen-code/web-shell/daemon-react-sdk';
import { I18nProvider, type Language } from '../../i18n';
import { DaemonPerfSummaryCard } from './DaemonPerfSummaryCard';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function renderPerf(
  perf?: DaemonStatusReport['runtime']['perf'],
  language: Language = 'en',
): HTMLDivElement {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <I18nProvider language={language}>
        <DaemonPerfSummaryCard perf={perf} />
      </I18nProvider>,
    );
  });
  return container;
}

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

describe('DaemonPerfSummaryCard', () => {
  it('renders event loop lag, prompt queue wait, and ACP pipe throughput', () => {
    const el = renderPerf({
      eventLoop: {
        p50Ms: 1.4,
        p99Ms: 18.6,
        maxMs: 42.2,
        meanMs: 2.3,
      },
      promptQueueWait: {
        count: 7,
        meanMs: 12.4,
        maxMs: 55.1,
        lastMs: 4.5,
      },
      pipe: {
        inbound: {
          count: 128,
          totalBytes: 512 * 1024,
          maxBytes: 16 * 1024,
        },
        outbound: {
          count: 1,
          totalBytes: 2048,
          maxBytes: 2048,
        },
      },
    });

    expect(el.querySelector('[data-daemon-section="perf"]')).not.toBeNull();
    const elGroup = el.querySelector('[data-perf-group="event-loop"]')!;
    expect(elGroup.textContent).toContain('1.4 ms');
    expect(elGroup.textContent).toContain('19 ms');
    expect(elGroup.textContent).toContain('42 ms');
    expect(elGroup.textContent).toContain('2.3 ms');

    const pqGroup = el.querySelector('[data-perf-group="prompt-queue-wait"]')!;
    expect(pqGroup.textContent).toContain('7');
    expect(pqGroup.textContent).toContain('12 ms');
    expect(pqGroup.textContent).toContain('55 ms');
    expect(pqGroup.textContent).toContain('4.5 ms');

    const pipeGroup = el.querySelector('[data-perf-group="acp-pipe"]')!;
    expect(pipeGroup.textContent).toContain('128 msgs');
    expect(pipeGroup.textContent).toContain('512 KB');
    expect(pipeGroup.textContent).toContain('max 16 KB');
    expect(pipeGroup.textContent).toContain('1 msg');
    expect(pipeGroup.textContent).toContain('2.0 KB');
  });

  it('shows a dash (never 0 ms) when promptQueueWait.lastMs is null', () => {
    const el = renderPerf({
      eventLoop: { p50Ms: 0, p99Ms: 0.5, maxMs: 1.2, meanMs: 0.2 },
      promptQueueWait: { count: 0, meanMs: 0, maxMs: 0, lastMs: null },
      pipe: {
        inbound: { count: 0, totalBytes: 0, maxBytes: 0 },
        outbound: { count: 0, totalBytes: 0, maxBytes: 0 },
      },
    });

    const pqGroup = el.querySelector('[data-perf-group="prompt-queue-wait"]')!;
    const lastDd = pqGroup.querySelectorAll('dd')[3];
    expect(lastDd?.textContent).toBe('—');
    expect(lastDd?.getAttribute('aria-label')).toBe('No samples');
  });

  it('omits prompt queue wait section cleanly when absent on an older perf payload', () => {
    const el = renderPerf({
      eventLoop: { p50Ms: 1, p99Ms: 5, maxMs: 10, meanMs: 2 },
      pipe: {
        inbound: { count: 4, totalBytes: 1024, maxBytes: 512 },
        outbound: { count: 2, totalBytes: 512, maxBytes: 256 },
      },
    });

    expect(el.querySelector('[data-perf-group="event-loop"]')).not.toBeNull();
    expect(
      el.querySelector('[data-perf-group="prompt-queue-wait"]'),
    ).toBeNull();
    expect(el.querySelector('[data-perf-group="acp-pipe"]')).not.toBeNull();
  });

  it('renders nothing when runtime.perf is absent', () => {
    const el = renderPerf(undefined);
    expect(el.innerHTML).toBe('');
  });

  it('renders localized headings and labels in zh-CN', () => {
    const el = renderPerf(
      {
        eventLoop: { p50Ms: 1.2, p99Ms: 8.4, maxMs: 15, meanMs: 2.1 },
        promptQueueWait: { count: 2, meanMs: 5, maxMs: 9, lastMs: null },
        pipe: {
          inbound: { count: 10, totalBytes: 4096, maxBytes: 1024 },
          outbound: { count: 5, totalBytes: 2048, maxBytes: 512 },
        },
      },
      'zh-CN',
    );

    expect(el.textContent).toContain('运行时瞬时性能');
    expect(el.textContent).toContain('事件循环延迟');
    expect(el.textContent).toContain('Prompt 队列等待');
    expect(el.textContent).toContain('ACP 管道吞吐');
    expect(el.textContent).toContain('10 条');
    expect(el.textContent).toContain('单条最大 1.0 KB');
  });
});
