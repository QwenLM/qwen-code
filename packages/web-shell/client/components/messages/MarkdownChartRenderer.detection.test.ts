/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WEB_SHELL_MARKDOWN_CHART,
  createMarkdownChartRegistry,
  hasRenderedChartBlock,
  resolveAssistantMarkdownChart,
  resolveChartRegistry,
} from './MarkdownChartRenderer';

function canonicalChart(title = 'Weekly orders'): string {
  return JSON.stringify({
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
      title: { text: title },
      xAxis: { type: 'category' },
      yAxis: { type: 'value' },
      series: [{ type: 'bar' }],
    },
  });
}

describe('hasRenderedChartBlock & resolveAssistantMarkdownChart', () => {
  const defaultRegistry = DEFAULT_WEB_SHELL_MARKDOWN_CHART.registry;

  it('detects closed registered chart fences across backticks, tildes, case, CRLF, and blockquotes', () => {
    expect(
      hasRenderedChartBlock(
        `Summary:\n\`\`\`markdown-chart\n${canonicalChart()}\n\`\`\``,
        defaultRegistry,
      ),
    ).toBe(true);
    expect(
      hasRenderedChartBlock(
        '```ECharts-FullData title="Sales"\r\n{"xAxis":{}}\r\n```',
        defaultRegistry,
      ),
    ).toBe(true);
    expect(
      hasRenderedChartBlock(
        '~~~markdown-chart\n{"version":1,"renderer":"echarts","spec":{}}\n~~~',
        defaultRegistry,
      ),
    ).toBe(true);
    expect(
      hasRenderedChartBlock(
        '> ```markdown-chart\n> {"version":1,"renderer":"echarts","spec":{}}\n> ```',
        defaultRegistry,
      ),
    ).toBe(true);
  });

  it('ignores non-chart fences, unclosed/empty fences, inline backticks, indented blocks, and nested fences', () => {
    expect(
      hasRenderedChartBlock('```ts\nconst x = 1;\n```', defaultRegistry),
    ).toBe(false);
    expect(
      hasRenderedChartBlock(
        '```markdown-chart\n{"version":1}',
        defaultRegistry,
      ),
    ).toBe(false);
    expect(
      hasRenderedChartBlock('```markdown-chart\n   \n```', defaultRegistry),
    ).toBe(false);
    expect(
      hasRenderedChartBlock(
        'Use ```markdown-chart``` inline syntax.',
        defaultRegistry,
      ),
    ).toBe(false);
    expect(
      hasRenderedChartBlock(
        '    ```markdown-chart\n    {"version":1}\n    ```',
        defaultRegistry,
      ),
    ).toBe(false);
    expect(
      hasRenderedChartBlock(
        '````markdown\n```markdown-chart\n{"version":1}\n```\n````',
        defaultRegistry,
      ),
    ).toBe(false);
    expect(
      hasRenderedChartBlock('```markdown-chart\n{"version":1}\n```', null),
    ).toBe(false);
  });

  it('respects custom host chart registries and resolveChartRegistry defaults', () => {
    const customRegistry = {
      has: (language: string) => language === 'custom-kpi',
    };
    expect(resolveChartRegistry(undefined)).toBe(defaultRegistry);
    expect(resolveChartRegistry(null)).toBeNull();
    expect(resolveChartRegistry(customRegistry)).toBe(customRegistry);
    expect(
      hasRenderedChartBlock('```custom-kpi\n{"value":42}\n```', customRegistry),
    ).toBe(true);
    expect(
      hasRenderedChartBlock(
        '```echarts-fulldata\n{"xAxis":{}}\n```',
        customRegistry,
      ),
    ).toBe(false);
  });

  it('resolves assistant chart customization consistently with Markdown gating', () => {
    const customChart = { registry: createMarkdownChartRegistry() };
    expect(resolveAssistantMarkdownChart(undefined, false)).toBe(
      DEFAULT_WEB_SHELL_MARKDOWN_CHART,
    );
    expect(resolveAssistantMarkdownChart({ chart: customChart }, false)).toBe(
      customChart,
    );
    expect(resolveAssistantMarkdownChart({ chart: customChart }, true)).toBe(
      undefined,
    );
    expect(
      resolveAssistantMarkdownChart(
        { chart: customChart, components: { code: 'code' } },
        false,
      ),
    ).toBe(undefined);
    expect(
      resolveAssistantMarkdownChart(
        { chart: customChart, components: { pre: 'pre' } },
        false,
      ),
    ).toBe(undefined);
    expect(
      resolveAssistantMarkdownChart(
        { renderCodeBlock: () => undefined },
        false,
      ),
    ).toBe(undefined);
    expect(
      resolveAssistantMarkdownChart(
        { chart: customChart, renderCodeBlock: () => undefined },
        false,
      ),
    ).toBe(customChart);
  });
});
