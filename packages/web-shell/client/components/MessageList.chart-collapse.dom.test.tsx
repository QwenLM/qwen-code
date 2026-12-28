// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Message } from '../adapters/types';
import {
  WebShellCustomizationProvider,
  type WebShellCustomization,
} from '../customization';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../themeContext';
import { TranscriptRenderModeProvider } from '../transcriptRenderMode';
import { createMarkdownChartRegistry } from './messages/MarkdownChartRenderer';

vi.mock('@tanstack/react-virtual', () => ({
  measureElement: () => 80,
  useVirtualizer: ({
    count,
    getItemKey,
  }: {
    count: number;
    getItemKey?: (index: number) => string | number;
  }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey ? getItemKey(index) : index,
        start: index * 80,
        size: 80,
      })),
    getTotalSize: () => count * 80,
    measureElement: () => {},
    resizeItem: () => {},
    itemSizeCache: new Map(),
    scrollToIndex: () => {},
    getOffsetForIndex: () => [0, 'start'],
  }),
}));

const { MessageList } = await import('./MessageList');
const { CompactModeContext } = await import('../WebShellContexts');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

class ResizeObserverStub {
  constructor(private readonly callback: ResizeObserverCallback) {}
  observe(target: Element) {
    this.callback(
      [
        {
          target,
          contentRect: { width: 640, height: 360 } as DOMRectReadOnly,
        } as ResizeObserverEntry,
      ],
      this as unknown as ResizeObserver,
    );
  }
  unobserve() {}
  disconnect() {}
}
(globalThis as { ResizeObserver?: unknown }).ResizeObserver =
  ResizeObserverStub;
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}

const mounted: Array<{ root: Root; container: HTMLElement }> = [];
afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
  vi.restoreAllMocks();
});

async function flushCharts(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function mountList(
  messages: Message[],
  props: Partial<ComponentProps<typeof MessageList>> = {},
  customization: WebShellCustomization = {},
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (
    nextMessages: Message[],
    nextProps: Partial<ComponentProps<typeof MessageList>> = {},
    nextCustomization: WebShellCustomization = customization,
  ) => {
    act(() => {
      root.render(
        <I18nProvider language="en">
          <ThemeProvider initialTheme="dark">
            <WebShellCustomizationProvider value={nextCustomization}>
              <CompactModeContext.Provider value={false}>
                <TranscriptRenderModeProvider value="interactive">
                  <MessageList
                    messages={nextMessages}
                    pendingApproval={null}
                    {...nextProps}
                  />
                </TranscriptRenderModeProvider>
              </CompactModeContext.Provider>
            </WebShellCustomizationProvider>
          </ThemeProvider>
        </I18nProvider>,
      );
    });
  };
  render(messages, props, customization);
  mounted.push({ root, container });
  return { container, rerender: render };
}

const MARKDOWN_CHART_CONTENT = [
  'Here is the weekly chart:',
  '```markdown-chart',
  JSON.stringify({
    version: 1,
    renderer: 'echarts',
    data: {
      kind: 'inline',
      dimensions: ['day', 'orders'],
      source: [
        ['Mon', 120],
        ['Tue', 200],
      ],
    },
    spec: {
      xAxis: { type: 'category' },
      yAxis: { type: 'value' },
      series: [{ type: 'bar' }],
    },
  }),
  '```',
].join('\n');

const ECHARTS_FULLDATA_CONTENT = [
  'Legacy chart:',
  '```echarts-fulldata',
  JSON.stringify({
    version: 1,
    data: {
      dimensions: ['day', 'orders'],
      source: [['Mon', 120]],
    },
    option: {
      xAxis: { type: 'category' },
      yAxis: { type: 'value' },
      series: [{ type: 'bar' }],
    },
  }),
  '```',
].join('\n');

describe('MessageList mid-turn rendered chart collapse (DOM)', () => {
  it('keeps rendered mid-turn charts mounted across turn completion without disposing ECharts while collapsing plain mid-turn steps', async () => {
    const instance = {
      setOption: vi.fn(),
      resize: vi.fn(),
      dispose: vi.fn(),
    };
    const runtime = { init: vi.fn(() => instance) };
    const customization: WebShellCustomization = {
      markdown: {
        chart: {
          registry: createMarkdownChartRegistry({
            loadECharts: async () => runtime,
          }),
        },
      },
    };
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'plot weekly orders' },
      { id: 'a-plain', role: 'assistant', content: 'Checking dataset...' },
      { id: 'a-chart', role: 'assistant', content: MARKDOWN_CHART_CONTENT },
      {
        id: 't1',
        role: 'tool_group',
        tools: [
          {
            callId: 'c1',
            toolName: 'run_shell_command',
            status: 'completed',
            args: { command: 'echo ok' },
          },
        ],
      },
      {
        id: 'a-final',
        role: 'assistant',
        content: 'All done. See the chart above.',
      },
    ];

    const { container, rerender } = mountList(
      messages,
      { isResponding: true },
      customization,
    );
    await flushCharts();

    expect(
      container.querySelector('.markdown-chart-placeholder'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Checking dataset...');
    expect(runtime.init).toHaveBeenCalledTimes(1);
    expect(instance.dispose).not.toHaveBeenCalled();

    rerender(messages, { isResponding: false }, customization);
    await flushCharts();

    expect(
      container.querySelector('.markdown-chart-placeholder'),
    ).not.toBeNull();
    expect(container.textContent).toContain('Here is the weekly chart:');
    expect(container.textContent).toContain('All done. See the chart above.');
    expect(container.textContent).not.toContain('Checking dataset...');
    expect(runtime.init).toHaveBeenCalledTimes(1);
    expect(instance.dispose).not.toHaveBeenCalled();

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="toggle-u1"]',
    );
    expect(toggle).not.toBeNull();
    act(() => {
      toggle?.click();
    });
    expect(container.textContent).toContain('Checking dataset...');
    expect(
      container.querySelector('.markdown-chart-placeholder'),
    ).not.toBeNull();
  });

  it('respects custom registries and disables chart exemption when components.code or renderCodeBlock overrides built-in charts', async () => {
    const customRegistry = {
      has: (language: string) => language === 'custom-kpi',
    } as NonNullable<
      NonNullable<WebShellCustomization['markdown']>['chart']
    >['registry'];
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'show charts' },
      {
        id: 'a-custom',
        role: 'assistant',
        content: 'Custom intro\n```custom-kpi\n{"value":42}\n```',
      },
      { id: 'a-echarts', role: 'assistant', content: ECHARTS_FULLDATA_CONTENT },
      {
        id: 't1',
        role: 'tool_group',
        tools: [{ callId: 'c1', toolName: 'Read', status: 'completed' }],
      },
      { id: 'a-final', role: 'assistant', content: 'Summary done' },
    ];

    const { container, rerender } = mountList(
      messages,
      { isResponding: false },
      { markdown: { chart: { registry: customRegistry } } },
    );
    expect(container.textContent).toContain('Custom intro');
    expect(container.textContent).not.toContain('Legacy chart:');
    expect(container.textContent).toContain('Summary done');

    rerender(
      messages,
      { isResponding: false },
      {
        markdown: {
          chart: { registry: customRegistry },
          components: { code: 'code' },
        },
      },
    );
    expect(container.textContent).not.toContain('Custom intro');
    expect(container.textContent).not.toContain('Legacy chart:');

    rerender(
      messages,
      { isResponding: false },
      {
        markdown: {
          renderCodeBlock: () => undefined,
        },
      },
    );
    expect(container.textContent).not.toContain('Custom intro');
    expect(container.textContent).not.toContain('Legacy chart:');
  });
});
