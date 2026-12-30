// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall } from '../../adapters/types';
import { WebShellCustomizationProvider } from '../../customization';
import { I18nProvider } from '../../i18n';

vi.mock('../../WebShellContexts', async () => {
  const { createContext } = await import('react');
  return {
    TodoTimelineContext: createContext(new Map()),
    TodoDetailContext: createContext(new Map()),
  };
});

const { ToolGroup } = await import('./ToolGroup');

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  for (const { root, container } of mounted.splice(0)) {
    act(() => root.unmount());
    container.remove();
  }
});

function makeTool(overrides: Partial<ACPToolCall> = {}): ACPToolCall {
  return {
    callId: 'call-1',
    toolName: 'Shell',
    status: 'completed',
    ...overrides,
  };
}

function renderZhToolGroup(tools: ACPToolCall[]): HTMLElement {
  return renderToolGroup(tools, 'zh-CN');
}

function renderToolGroup(
  tools: ACPToolCall[],
  language: 'en' | 'zh-CN' = 'en',
): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <I18nProvider language={language}>
        <WebShellCustomizationProvider value={{}}>
          <ToolGroup tools={tools} />
        </WebShellCustomizationProvider>
      </I18nProvider>,
    );
  });
  mounted.push({ root, container });
  return container;
}

describe('file location badges', () => {
  it.each(['list_directory', 'read_file', 'write_file', 'search_files'])(
    'marks local-files %s without a path or live bridge',
    (name) => {
      const container = renderToolGroup([
        makeTool({ toolName: `mcp__local-files__${name}` }),
      ]);
      const button = container.querySelector('button')!;
      expect(button.textContent).toContain('On device');
      expect(button.textContent).not.toContain('Workspace');
    },
  );

  it('distinguishes grouped calls with the same path by tool name alone', () => {
    const names = [
      'mcp__local-files__read_file',
      'read_file',
      'WriteFile',
      'edit',
      'grep_search',
      'mcp__other__read_file',
      'mcp__other__edit',
      'mcp__other__write_file',
      'mcp__local-files__read_file_extra',
      'Shell',
    ];
    const container = renderToolGroup(
      names.map((toolName, i) =>
        makeTool({ callId: String(i), toolName, args: { path: 'notes.md' } }),
      ),
    );
    act(() => container.querySelector('button')!.click());
    const lines = container.querySelectorAll(
      '[class*="chatSummaryGroup"] [class*="lineMain"]',
    );
    expect(
      Array.from(lines, (line) =>
        line.textContent?.match(/On device|Workspace/g),
      ),
    ).toEqual([
      ['On device'],
      ['Workspace'],
      ['Workspace'],
      ['Workspace'],
      ['Workspace'],
      null,
      null,
      null,
      null,
      null,
    ]);
  });
});

describe('compact MCP tool summary rows', () => {
  const jdUrl =
    'https://so.m.jd.com/ware/search.action?keyword=homepod&sort=price&page=1';
  const scriptSource =
    '() => {\n  const h = document.documentElement.innerHTML;\n  return h.slice(0, 100);\n}';

  it('renders a short running browser summary without double prefix, raw JSON, or query URL', () => {
    const container = renderZhToolGroup([
      makeTool({
        toolName: 'mcp__browser__new_page',
        status: 'in_progress',
        title: `new_page (browser MCP Server): ${JSON.stringify({ timeout: 25000, url: jdUrl })}`,
        args: { timeout: 25000, url: jdUrl },
      }),
    ]);

    const button = container.querySelector('button') as HTMLButtonElement;
    expect(button.textContent).toBe('正在打开 so.m.jd.com');
    expect(button.textContent).not.toContain('正在执行 正在打开');
    expect(button.textContent).not.toContain('mcp__browser__new_page');
    expect(button.textContent).not.toContain('timeout');
    expect(button.textContent).not.toContain('keyword=homepod');
    expect(
      button.querySelector('[class*="chatSummaryTextActive"]'),
    ).not.toBeNull();
    expect(button.querySelector('svg circle')).not.toBeNull();
    expect(button.querySelector('[class*="chatChevronRight"]')).not.toBeNull();
  });

  it.each(['failed', 'completed'] as const)(
    'keeps cancelled %s rows free of failure icons',
    (status) => {
      const container = renderZhToolGroup([
        makeTool({
          toolName: 'mcp__browser__evaluate_script',
          status,
          wasCancelled: true,
          args: { function: scriptSource },
        }),
      ]);
      const button = container.querySelector('button')!;
      expect(button.textContent).toContain('已取消执行页面脚本');
      expect(button.querySelector('[class*="iconError"]')).toBeNull();
      act(() => button.click());
      expect(container.textContent).toContain('innerHTML');
      expect(container.querySelector('[class*="iconError"]')).toBeNull();
    },
  );

  it.each(['completed', 'in_progress'] as const)(
    'does not mark a %s MCP summary as failed',
    (status) => {
      const container = renderZhToolGroup([
        makeTool({ toolName: 'mcp__browser__click', status }),
      ]);
      const button = container.querySelector('button')!;
      expect(button.textContent).toContain('点击');
      expect(button.querySelector('[class*="iconError"]')).toBeNull();
      expect(
        button.querySelector('[class*="chatSummaryTextFailed"]'),
      ).toBeNull();
    },
  );

  it('renders completed and failed browser summaries and expands original details cleanly', () => {
    const failed = renderZhToolGroup([
      makeTool({
        toolName: 'mcp__browser__evaluate_script',
        status: 'failed',
        title: `evaluate_script (browser MCP Server): ${JSON.stringify({ function: scriptSource })}`,
        args: { function: scriptSource },
        content: [{ type: 'content', content: { type: 'text', text: 'boom' } }],
      }),
    ]);

    const button = failed.querySelector('button') as HTMLButtonElement;
    expect(button.textContent).toContain('执行页面脚本失败');
    expect(button.textContent).not.toContain('innerHTML');
    expect(button.textContent).not.toContain('MCP Server');
    expect(button.querySelector('[class*="iconError"]')).not.toBeNull();
    expect(
      button.querySelector('[class*="chatSummaryTextFailed"]'),
    ).not.toBeNull();
    expect(button.querySelector('svg circle')).not.toBeNull();

    act(() => button.click());
    expect(
      failed.querySelector('[class*="expandedCardTitle"]')?.textContent,
    ).toBe('mcp__browser__evaluate_script');
    expect(failed.querySelector('[class*="expandedCardDetail"]')).toBeNull();
    expect(failed.textContent).toContain('innerHTML');
    expect(failed.textContent).toContain('boom');

    act(() => button.click());
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });

  it('uses compact summaries inside multi-tool groups and keeps long titles visible on expand', () => {
    const longPageTitle = '京东自营旗舰店超长商品搜索结果页面标题'.repeat(4);
    expect(longPageTitle.length).toBeGreaterThan(60);

    const runningGroup = renderZhToolGroup([
      makeTool({
        callId: 'call-1',
        toolName: 'mcp__browser__new_page',
        status: 'in_progress',
        args: { timeout: 25000, url: jdUrl },
      }),
      makeTool({
        callId: 'call-2',
        toolName: 'mcp__browser__evaluate_script',
        status: 'completed',
        args: { function: scriptSource },
      }),
    ]);

    const runningButton = runningGroup.querySelector(
      'button',
    ) as HTMLButtonElement;
    expect(runningButton.textContent).toContain('正在打开 so.m.jd.com');
    expect(runningButton.textContent).not.toContain('正在执行 正在打开');

    const completedGroup = renderZhToolGroup([
      makeTool({
        callId: 'call-1',
        toolName: 'mcp__browser__new_page',
        status: 'completed',
        title: `new_page (browser MCP Server): ${JSON.stringify({ timeout: 25000, url: jdUrl })}`,
        args: { timeout: 25000, url: jdUrl },
        rawOutput: { pageTitle: longPageTitle },
      }),
      makeTool({
        callId: 'call-2',
        toolName: 'mcp__browser__evaluate_script',
        status: 'completed',
        title: `evaluate_script (browser MCP Server): ${JSON.stringify({ function: scriptSource })}`,
        args: { function: scriptSource },
      }),
    ]);

    act(() => completedGroup.querySelector('button')?.click());
    const lines = completedGroup.querySelectorAll(
      '[class*="chatSummaryGroup"] [class*="lineMain"]',
    );
    expect(lines).toHaveLength(2);
    expect(lines[0].textContent).toContain(`已打开 ${longPageTitle}`);
    expect(lines[0].textContent).not.toContain('mcp__browser__new_page');
    expect(lines[0].textContent).not.toContain('MCP Server');
    expect(lines[1].textContent).toContain('已执行页面脚本');
    expect(lines[1].textContent).not.toContain('innerHTML');

    act(() => (lines[0] as HTMLElement).click());
    expect(lines[0].textContent).toContain(`已打开 ${longPageTitle}`);
    expect(
      completedGroup.querySelector('[class*="expandedCardTitle"]')?.textContent,
    ).toBe('mcp__browser__new_page');
    expect(completedGroup.textContent).toContain(jdUrl);
  });
});
