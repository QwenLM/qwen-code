// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import postcss from 'postcss';
import { act, createContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../i18n';
import { TurnCollapseLabel, TurnExecution } from './TurnExecution';
import turnCollapseStyles from './TurnCollapseRow.module.css';

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../WebShellContexts', () => ({
  CompactModeContext: createContext(false),
  TodoTimelineContext: createContext(new Map()),
  TodoDetailContext: createContext(new Map()),
}));

vi.mock('./MessageItem', () => ({
  MessageItem: ({ message }: { message: Message }) => (
    <div data-testid={`msg-${message.id}`}>{message.role}</div>
  ),
}));

import { MessageList } from './MessageList';

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

afterEach(() => {
  while (mounted.length > 0) {
    const { root, container } = mounted.pop()!;
    act(() => {
      root.unmount();
    });
    container.remove();
  }
  vi.useRealTimers();
});

function renderNode(node: ReactNode, language: WebShellLanguage = 'en') {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  mounted.push({ root, container });
  return container;
}

function makeTool(
  callId: string,
  toolName: string,
  status: ACPToolCall['status'] = 'completed',
  extra: Partial<ACPToolCall> = {},
): ACPToolCall {
  return {
    callId,
    toolName,
    kind: 'other',
    status,
    title: toolName,
    ...extra,
  };
}

function hoverElement(target: HTMLElement): HTMLElement | null {
  act(() => {
    target.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
    target.dispatchEvent(new Event('pointermove', { bubbles: true }));
  });
  act(() => {
    vi.advanceTimersByTime(250);
  });
  return document.querySelector<HTMLElement>('[data-turn-summary-tooltip]');
}

function unhoverElement(target: HTMLElement | null): void {
  if (!target) return;
  act(() => {
    target.dispatchEvent(new MouseEvent('pointerout', { bubbles: true }));
    target.dispatchEvent(new MouseEvent('pointerleave', { bubbles: true }));
  });
}

function hoverMoreKinds(container: HTMLElement): HTMLElement {
  const badge = container.querySelector<HTMLElement>('[data-turn-more-kinds]')!;
  const tooltip = hoverElement(badge);
  expect(tooltip).not.toBeNull();
  return tooltip!;
}

function unhoverMoreKinds(container: HTMLElement): void {
  unhoverElement(
    container.querySelector<HTMLElement>('[data-turn-more-kinds]'),
  );
}

describe('TurnExecution & TurnCollapseRow responsive headers', () => {
  it('renders structured non-breaking items with separable dots and zh-CN/zh-TW compact labels', () => {
    const tools: ACPToolCall[] = [
      makeTool('f1', 'run_shell_command', 'failed'),
      makeTool('c1', 'run_shell_command', 'failed', { wasCancelled: true }),
      makeTool('e1', 'edit'),
      makeTool('s1', 'run_shell_command'),
      makeTool('r1', 'read_file'),
      makeTool('g1', 'grep_search'),
      makeTool('a1', 'agent'),
      makeTool('t1', 'todo_write'),
      makeTool('o1', 'monitor'),
    ];

    const zhCn = renderNode(<TurnExecution tools={tools} />, 'zh-CN');
    const execCn = zhCn.querySelector('[data-turn-execution]')!;
    expect(execCn.textContent).toBe(
      '编辑文件 1 次 · 执行命令 2 次 · 读取文件 1 次 · 搜索 1 次 · 智能体 1 个 · 更新任务清单 1 次 · 其他工具 1 次',
    );
    expect(
      execCn.querySelectorAll(`.${turnCollapseStyles.summaryItem}`),
    ).toHaveLength(7);
    expect(
      execCn.querySelectorAll(`.${turnCollapseStyles.itemSep}`),
    ).toHaveLength(6);
    expect(execCn.querySelector('.text-destructive')).toBeNull();

    const zhTw = renderNode(<TurnExecution tools={tools} />, 'zh-TW');
    const execTw = zhTw.querySelector('[data-turn-execution]')!;
    expect(execTw.textContent).toBe(
      '編輯檔案 1 次 · 執行命令 2 次 · 讀取檔案 1 次 · 搜尋 1 次 · 智慧體 1 個 · 更新任務清單 1 次 · 其他工具 1 次',
    );

    const failedOnly = renderNode(
      <TurnExecution
        tools={[
          makeTool('f1', 'run_shell_command', 'failed'),
          makeTool('f2', 'read_file', 'failed'),
        ]}
      />,
      'zh-CN',
    );
    const execFailedOnly = failedOnly.querySelector('[data-turn-execution]')!;
    expect(execFailedOnly.textContent).toBe('执行命令 1 次 · 读取文件 1 次');
    expect(execFailedOnly.querySelector('.text-destructive')).toBeNull();

    const pendingOnly = renderNode(
      <TurnExecution
        tools={[
          makeTool('p1', 'read_file', 'running'),
          makeTool('p2', 'edit', 'pending'),
        ]}
      />,
      'zh-CN',
    );
    expect(
      pendingOnly.querySelector('[data-turn-execution]')?.textContent,
    ).toBe('工具 2 次');

    const compactIcons = renderNode(
      <TurnExecution tools={tools} compactIcons />,
      'zh-CN',
    );
    const iconExec = compactIcons.querySelector(
      '[data-turn-execution-mode="icons"]',
    )!;
    const stats = iconExec.querySelectorAll('[data-turn-stat]');
    expect(stats).toHaveLength(7);
    expect(iconExec.querySelector('[data-turn-stat="failed"]')).toBeNull();
    expect(stats[0]?.getAttribute('data-turn-stat')).toBe('editedFiles');
    expect(stats[1]?.getAttribute('data-turn-stat')).toBe('ranCommands');
    expect(stats[1]?.getAttribute('aria-label')).toBe('执行命令 2 次');
    expect(stats[1]?.textContent).toBe('2');
    expect(stats[4]?.getAttribute('data-turn-stat')).toBe('ranAgents');
    expect(stats[4]?.getAttribute('aria-label')).toBe('智能体 1 个');
    expect(stats[6]?.getAttribute('data-turn-stat')).toBe('otherTools');
    expect(stats[6]?.getAttribute('aria-label')).toBe('其他工具 1 次');
  });

  it('shows a confirmed edit basename in icon mode and only sets native title when truncated', () => {
    vi.useFakeTimers();
    const write = makeTool('w', 'write_file', 'completed', {
      args: { path: '/work/report.md' },
    });
    const container = renderNode(
      <MessageList
        messages={[
          { id: 'u', role: 'user', content: 'Write', timestamp: 1000 },
          {
            id: 'g',
            role: 'tool_group',
            content: '',
            timestamp: 2000,
            tools: [write],
          },
          { id: 'a', role: 'assistant', content: 'Done', timestamp: 4000 },
        ]}
        isResponding={false}
      />,
      'zh-CN',
    );
    const action = container.querySelector<HTMLElement>(
      '[data-turn-execution]',
    )!;
    expect(action.getAttribute('data-turn-execution-mode')).toBe('labeled');
    expect(action.textContent).toBe('编辑文件 report.md');
    expect(action.querySelector('svg')).not.toBeNull();
    expect(action.getAttribute('title')).toBeNull();
    const row = action.closest('[aria-expanded]')!;
    expect(row.getAttribute('title')).toBeNull();
    expect(row.textContent).toContain('3秒');
    expect(row.getAttribute('aria-expanded')).toBe('false');

    // No redundant rich tooltip when hovering a single-file edit or its duration.
    expect(hoverElement(action)).toBeNull();
    unhoverElement(action);
    const durationEl = container.querySelector<HTMLElement>(
      '[data-turn-duration]',
    )!;
    expect(hoverElement(durationEl)).toBeNull();
    unhoverElement(durationEl);

    // Native title appears only when the filename actually overflows its box.
    const editName = action.querySelector<HTMLElement>(
      `.${turnCollapseStyles.editName}`,
    )!;
    let simulatedScrollWidth = 100;
    Object.defineProperty(editName, 'clientWidth', {
      configurable: true,
      get: () => 120,
    });
    Object.defineProperty(editName, 'scrollWidth', {
      configurable: true,
      get: () => simulatedScrollWidth,
    });
    act(() => {
      editName.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(editName.getAttribute('title')).toBeNull();
    simulatedScrollWidth = 240;
    act(() => {
      editName.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(editName.getAttribute('title')).toBe('编辑文件 report.md');
    simulatedScrollWidth = 100;
    act(() => {
      editName.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(editName.getAttribute('title')).toBeNull();

    act(() => action.click());
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-testid="msg-g"]')).not.toBeNull();

    const edit = makeTool('e', 'edit', 'completed', {
      args: { file_path: '/work/report.md' },
    });
    expect(renderNode(<TurnExecution tools={[edit]} />).textContent).toBe(
      'Edit report.md',
    );
    const narrow = renderNode(
      <TurnExecution tools={[write, edit]} compactIcons />,
      'zh-CN',
    );
    const stat = narrow.querySelector('[data-turn-stat="editedFiles"]')!;
    expect(stat.textContent).toBe('report.md');
    expect(stat.getAttribute('aria-label')).toBe('编辑文件 report.md');
    expect(stat.querySelector('svg')).not.toBeNull();
  });

  it.each([
    [false, 'labeled', '命令 4 读取 3'],
    [true, 'compact', '命令 4 读取 3'],
  ] as const)(
    'summarizes calls with labeled icons, not distinct files (compact=%s)',
    (compact, mode, text) => {
      const tools = Array.from({ length: 7 }, (_, i) =>
        i < 4
          ? makeTool(String(i), 'run_shell_command')
          : makeTool(String(i), 'read_file', 'completed', {
              args: { file_path: '/work/report.md' },
            }),
      );
      const row = renderNode(
        <TurnCollapseLabel
          tools={tools}
          turnCollapse={{ toolCallCount: 7 }}
          displayElapsedMs={61_000}
          isLive={false}
          compact={compact}
        />,
        'zh-CN',
      );
      const execution = row.querySelector<HTMLElement>('[data-turn-execution]');
      expect(execution?.getAttribute('data-turn-execution-mode')).toBe(mode);
      expect(execution?.textContent).toBe(text);
      expect(execution?.querySelectorAll('svg')).toHaveLength(2);
      expect(row.querySelector('[data-turn-duration]')?.textContent).toBe(
        '1分1秒',
      );
    },
  );

  it.each([
    ['ru', 'Правки 1'],
    ['ar', 'تعديلات 1'],
    ['en', '1 task update'],
  ] as const)(
    'avoids success wording for failed actions in %s',
    (language, expected) => {
      const row = renderNode(
        <TurnCollapseLabel
          tools={[
            makeTool(
              'failed',
              language === 'en' ? 'todo_write' : 'edit',
              'failed',
            ),
          ]}
          turnCollapse={{}}
          displayElapsedMs={undefined}
          isLive={false}
        />,
        language,
      );
      expect(row.textContent).toBe(expected);
      expect(
        row
          .querySelector(`.${turnCollapseStyles.desktopSummary}`)
          ?.getAttribute('aria-description'),
      ).toBe(expected);
    },
  );

  it('shows labeled icons with wide Top-3/compact Top-2 overflow, inline compact tokens, and hidden-only +N tooltip', () => {
    vi.useFakeTimers();
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Audit PR', timestamp: 1_000_000 },
      {
        id: 'th1',
        role: 'thinking',
        content: 'Check details',
        timestamp: 1_005_000,
      },
      {
        id: 'g1',
        role: 'tool_group',
        content: '',
        timestamp: 1_010_000,
        tools: [
          makeTool('f1', 'run_shell_command', 'failed'),
          makeTool('e1', 'edit'),
          makeTool('e2', 'write_file'),
          makeTool('r1', 'read_file'),
          makeTool('a1', 'agent'),
        ],
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Done',
        timestamp: 1_000_000 + (6 * 3600 + 11 * 60 + 22) * 1000,
        usage: {
          inputTokens: 337_400_000,
          cachedTokens: 331_000_000,
          outputTokens: 921_500,
        },
      },
    ];
    const container = renderNode(
      <MessageList messages={messages} isResponding={false} />,
      'zh-CN',
    );
    const label = container.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(label.getAttribute('title')).toBeNull();
    const execution = label.querySelector<HTMLElement>(
      '[data-turn-execution-mode="labeled"]',
    )!;
    expect(execution).not.toBeNull();
    expect(execution.querySelector('[data-turn-stat="failed"]')).toBeNull();
    expect(
      execution
        .querySelector('[data-turn-stat="ranCommands"]')
        ?.getAttribute('title'),
    ).toBeNull();
    expect(
      execution
        .querySelector('[data-turn-stat="ranCommands"]')
        ?.getAttribute('aria-label'),
    ).toBe('执行命令 1 次');
    expect(execution.querySelectorAll('svg')).toHaveLength(3);
    expect(label.querySelector('[data-turn-token-metric]')?.textContent).toBe(
      '↑337.4M (98%) ↓921.5k',
    );
    expect(label.querySelector('[data-turn-duration]')?.textContent).toBe(
      '6小时11分',
    );
    const sep = label.querySelector(`.${turnCollapseStyles.itemSep}`);
    expect(sep?.textContent).toBe(' · ');
    expect(sep?.getAttribute('aria-hidden')).toBe('true');
    expect(
      label.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
    ).toBeNull();
    expect(execution.textContent).toBe('编辑 2 命令 1 读取 1 +1');
    expect(label.textContent).not.toContain('331.0M');
    expect(label.textContent).not.toContain('思考');

    // Compact desktop collapses after Top-2 instead of Top-3 and without provider falls back to native title on +N only.
    const compactRow = renderNode(
      <TurnCollapseLabel
        tools={[
          makeTool('e1', 'edit'),
          makeTool('s1', 'run_shell_command'),
          makeTool('r1', 'read_file'),
          makeTool('a1', 'agent'),
        ]}
        turnCollapse={{ inputTokens: 1200, outputTokens: 45 }}
        displayElapsedMs={19_000}
        isLive={true}
        compact={true}
      />,
      'en',
    );
    expect(
      compactRow.querySelector('[data-turn-execution-mode="compact"]')
        ?.textContent,
    ).toBe('1 edit 1 command +2');
    expect(
      compactRow.querySelector('[data-turn-more-kinds]')?.getAttribute('title'),
    ).toBe('1 read · 1 agent');
    expect(
      compactRow
        .querySelector<HTMLElement>(`.${turnCollapseStyles.processedLabel}`)
        ?.getAttribute('title'),
    ).toBeNull();
    expect(
      compactRow.querySelector('[data-turn-token-metric]')?.textContent,
    ).toBe('↑1.2k ↓45');
    expect(compactRow.querySelector('[data-turn-duration]')?.textContent).toBe(
      '19s',
    );

    // Hovering visible action stats or right-aligned metrics opens no tooltip.
    const visibleStat = execution.querySelector<HTMLElement>(
      '[data-turn-stat="editedFiles"]',
    )!;
    expect(hoverElement(visibleStat)).toBeNull();
    unhoverElement(visibleStat);
    const tokenMetric = label.querySelector<HTMLElement>(
      '[data-turn-token-metric]',
    )!;
    expect(hoverElement(tokenMetric)).toBeNull();
    unhoverElement(tokenMetric);

    // Screen readers keep full aria-description; keyboard focus opens only the hidden +N tooltip.
    const toggleRow = label.closest<HTMLElement>('[role="button"]')!;
    expect(toggleRow.getAttribute('aria-description')).toContain(
      '编辑文件 2 次 · 执行命令 1 次 · 读取文件 1 次 · 智能体 1 个',
    );
    expect(toggleRow.getAttribute('aria-description')).toContain(
      '6小时11分22秒',
    );
    expect(toggleRow.getAttribute('aria-description')).toContain(
      '↑337.4M (331.0M 缓存, 98%) ↓921.5k',
    );
    expect(toggleRow.getAttribute('aria-description')).toContain('思考 1 次');
    act(() => {
      toggleRow.focus();
    });
    const keyboardTooltip = document.querySelector<HTMLElement>(
      '[data-turn-summary-tooltip]',
    );
    expect(keyboardTooltip?.firstElementChild?.textContent).toBe('智能体 1');
    act(() => {
      toggleRow.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      );
    });
    expect(document.querySelector('[data-turn-summary-tooltip]')).toBeNull();
    act(() => {
      toggleRow.blur();
    });

    // Step-less desktop turns show inline tokens and open no hover tooltip.
    const stepLessContainer = renderNode(
      <MessageList
        messages={[
          { id: 'u-sl', role: 'user', content: 'Hi', timestamp: 1_000 },
          {
            id: 'a-sl',
            role: 'assistant',
            content: 'Hello',
            timestamp: 2_000,
            usage: { inputTokens: 1_200, outputTokens: 45 },
          },
        ]}
        isResponding={false}
      />,
      'en',
    );
    const stepLessSummary = stepLessContainer.querySelector<HTMLElement>(
      `.${turnCollapseStyles.desktopSummary}`,
    )!;
    expect(stepLessSummary.getAttribute('tabindex')).toBeNull();
    expect(stepLessSummary.getAttribute('aria-description')).toContain(
      '↑1.2k ↓45',
    );
    expect(
      stepLessContainer.querySelector('[data-turn-token-metric]')?.textContent,
    ).toBe('↑1.2k ↓45');
    expect(hoverElement(stepLessSummary)).toBeNull();
    unhoverElement(stepLessSummary);

    // Hovering +N reveals ONLY the hidden categories, without repeating visible stats or metrics.
    const tooltip = hoverMoreKinds(container);
    expect(tooltip.firstElementChild?.textContent).toBe('智能体 1');
    expect(tooltip.textContent).not.toContain('编辑');
    expect(tooltip.textContent).not.toContain('337.4M');
    expect(tooltip.textContent).not.toContain('6小时11分22秒');
    expect(tooltip.textContent).not.toContain('思考');
    unhoverMoreKinds(container);

    // Non-overflowing pending/running turn opens no tooltip and keeps non-duplicated aria-description.
    const pendingContainer = renderNode(
      <MessageList
        messages={[
          { id: 'u-p', role: 'user', content: 'Wait', timestamp: 1_000 },
          {
            id: 'g-p',
            role: 'tool_group',
            content: '',
            timestamp: 2_000,
            tools: [
              makeTool('p1', 'read_file', 'running'),
              makeTool('p2', 'edit', 'pending'),
            ],
          },
          { id: 'a-p', role: 'assistant', content: 'Done', timestamp: 4_000 },
        ]}
        isResponding={false}
      />,
      'en',
    );
    const pendingRow = pendingContainer.querySelector<HTMLElement>(
      '[role="button"][aria-expanded]',
    )!;
    expect(pendingRow.getAttribute('aria-description')).toBe(
      '2 tool calls · 3s',
    );
    expect(
      hoverElement(
        pendingContainer.querySelector<HTMLElement>('[data-turn-execution]')!,
      ),
    ).toBeNull();
  });

  it('keeps call summaries for mixed, failed, incomplete or ambiguous edits', () => {
    const edit = makeTool('e', 'edit', 'completed', {
      args: { file_path: '/src/a.ts' },
    });
    for (const tools of [
      [
        edit,
        makeTool('w', 'write_file', 'completed', {
          args: { path: '/test/a.ts' },
        }),
      ],
      [edit, makeTool('r', 'read_file')],
      [edit, makeTool('w', 'write_file', 'failed')],
      [edit, makeTool('w', 'write_file', 'pending')],
      [edit, makeTool('w', 'write_file')],
      [{ ...edit, args: { file_path: '/src/a.ts\u202etxt' } }],
      [{ ...edit, args: { file_path: '/src/a.ts\n.txt' } }],
      [{ ...edit, locations: [{ file: '/test/a.ts' }] }],
      [{ ...edit, content: [{ type: 'diff' as const, path: '/test/a.ts' }] }],
    ]) {
      const container = renderNode(<TurnExecution tools={tools} />, 'zh-CN');
      expect(container.textContent).toMatch(/编辑文件 [12] 次/);
      expect(container.textContent).not.toContain('a.ts');
    }
  });

  it('inlines compact token metrics on the narrow header first line and never renders a thoughts row', () => {
    const originalClientWidth = Object.getOwnPropertyDescriptor(
      HTMLElement.prototype,
      'clientWidth',
    );
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => 390,
    });
    try {
      const messages: Message[] = [
        { id: 'u1', role: 'user', content: 'Audit PR', timestamp: 1_000_000 },
        {
          id: 'th1',
          role: 'thinking',
          content: 'Check details',
          timestamp: 1_005_000,
        },
        {
          id: 'g1',
          role: 'tool_group',
          content: '',
          timestamp: 1_010_000,
          tools: [
            makeTool('f1', 'run_shell_command', 'failed'),
            makeTool('e1', 'edit'),
            makeTool('e2', 'write_file'),
            makeTool('a1', 'agent'),
          ],
        },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Done',
          timestamp: 1_000_000 + (6 * 3600 + 11 * 60 + 22) * 1000,
          usage: {
            inputTokens: 337_400_000,
            cachedTokens: 331_000_000,
            outputTokens: 921_500,
          },
        },
      ];
      const container = renderNode(
        <MessageList messages={messages} isResponding={false} />,
        'zh-CN',
      );
      const toggleRow = container.querySelector<HTMLElement>(
        '[role="button"][aria-expanded]',
      )!;
      const label = container.querySelector<HTMLElement>(
        `.${turnCollapseStyles.processedLabel}`,
      )!;
      expect(toggleRow.getAttribute('aria-expanded')).toBe('false');
      expect(
        label.querySelector('[data-turn-execution-mode="icons"]'),
      ).not.toBeNull();
      expect(label.querySelector('[data-turn-duration]')?.textContent).toBe(
        '6小时11分',
      );
      expect(
        label.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
      ).toBeNull();
      const collapsedToken = label.querySelector<HTMLElement>(
        '[data-turn-token-metric]',
      )!;
      expect(collapsedToken.textContent).toBe('↑337.4M (98%) ↓921.5k');
      expect(collapsedToken.textContent).not.toContain('缓存');
      expect(collapsedToken.textContent).not.toContain('331.0M');
      expect(
        collapsedToken.closest(`.${turnCollapseStyles.narrowPrimaryRow}`),
      ).not.toBeNull();
      expect(
        collapsedToken
          .closest(`.${turnCollapseStyles.narrowPrimaryRow}`)
          ?.querySelector('[data-turn-duration]'),
      ).not.toBeNull();
      expect(label.textContent).not.toContain('思考');
      expect(label.title).toContain('6小时11分22秒');
      expect(label.title).toContain('331.0M 缓存, 98%');
      expect(label.title).toContain('思考 1 次');
      expect(toggleRow.getAttribute('aria-description')).toContain(
        '6小时11分22秒',
      );
      expect(toggleRow.getAttribute('aria-description')).toContain(
        '↑337.4M (331.0M 缓存, 98%) ↓921.5k',
      );
      expect(toggleRow.getAttribute('aria-description')).toContain('思考 1 次');

      act(() => toggleRow.click());
      expect(toggleRow.getAttribute('aria-expanded')).toBe('true');
      expect(
        label.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
      ).toBeNull();
      expect(label.querySelector('[data-turn-token-metric]')?.textContent).toBe(
        '↑337.4M (98%) ↓921.5k',
      );

      act(() => toggleRow.click());
      expect(toggleRow.getAttribute('aria-expanded')).toBe('false');
      expect(
        label.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
      ).toBeNull();
      expect(label.querySelector('[data-turn-token-metric]')?.textContent).toBe(
        '↑337.4M (98%) ↓921.5k',
      );

      // Live and thought-only turns without token usage stay single-row even when expanded.
      const liveContainer = renderNode(
        <MessageList
          messages={[
            { id: 'u2', role: 'user', content: 'Run checks', timestamp: 1_000 },
            {
              id: 'th2',
              role: 'thinking',
              content: 'First check',
              timestamp: 2_000,
            },
            {
              id: 'g2',
              role: 'tool_group',
              content: '',
              timestamp: 3_000,
              tools: [makeTool('s1', 'run_shell_command', 'completed')],
            },
            {
              id: 'th3',
              role: 'thinking',
              content: 'Second check',
              timestamp: 4_000,
            },
          ]}
          isResponding={true}
        />,
        'en',
      );
      const liveToggle = liveContainer.querySelector<HTMLElement>(
        '[role="button"][aria-expanded]',
      )!;
      const liveLabel = liveContainer.querySelector<HTMLElement>(
        `.${turnCollapseStyles.processedLabel}`,
      )!;
      expect(liveToggle.getAttribute('aria-expanded')).toBe('true');
      expect(
        liveLabel.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
      ).toBeNull();
      expect(liveLabel.querySelector('[data-turn-token-metric]')).toBeNull();
      expect(liveLabel.textContent).not.toContain('thought');
      expect(liveLabel.title).toContain('2 thoughts');
      expect(liveToggle.getAttribute('aria-description')).toContain(
        '2 thoughts',
      );

      // Step-less turns have no expand control, so their token usage must be
      // visible inline on the first line rather than title-only.
      const stepLessContainer = renderNode(
        <MessageList
          messages={[
            { id: 'u3', role: 'user', content: 'Hi', timestamp: 1_000 },
            {
              id: 'a3',
              role: 'assistant',
              content: 'Hello',
              timestamp: 2_000,
              usage: { inputTokens: 1_200, outputTokens: 45 },
            },
          ]}
          isResponding={false}
        />,
        'en',
      );
      const stepLessLabel = stepLessContainer.querySelector<HTMLElement>(
        `.${turnCollapseStyles.processedLabel}`,
      )!;
      expect(
        stepLessLabel.querySelector(`.${turnCollapseStyles.summaryMetrics}`),
      ).toBeNull();
      expect(
        stepLessLabel.querySelector('[data-turn-token-metric]')?.textContent,
      ).toBe('↑1.2k ↓45');
      expect(stepLessLabel.title).toContain('↑1.2k ↓45');
    } finally {
      if (originalClientWidth) {
        Object.defineProperty(
          HTMLElement.prototype,
          'clientWidth',
          originalClientWidth,
        );
      } else {
        delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
      }
    }
  });

  it('omits seconds for completed hour-scale turns while preserving exact title and ticking live timers', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(10_000_000));

    const longFinishedMessages: Message[] = [
      { id: 'u1', role: 'user', content: 'Audit PR', timestamp: 1_000_000 },
      {
        id: 'g1',
        role: 'tool_group',
        content: '',
        timestamp: 1_010_000,
        tools: [makeTool('t1', 'read_file')],
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Done',
        timestamp: 1_000_000 + (6 * 3600 + 11 * 60 + 22) * 1000,
        usage: {
          inputTokens: 337_400_000,
          cachedTokens: 331_000_000,
          outputTokens: 921_500,
        },
      },
    ];

    const finishedZh = renderNode(
      <MessageList messages={longFinishedMessages} isResponding={false} />,
      'zh-CN',
    );
    const labelZh = finishedZh.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(labelZh.querySelector('[data-turn-duration]')?.textContent).toBe(
      '6小时11分',
    );
    expect(labelZh.textContent).not.toContain('6小时11分22秒');
    expect(
      labelZh.closest('[role="button"]')?.getAttribute('aria-description'),
    ).toContain('6小时11分22秒');
    expect(
      hoverElement(labelZh.querySelector<HTMLElement>('[data-turn-duration]')!),
    ).toBeNull();

    const finishedEn = renderNode(
      <MessageList messages={longFinishedMessages} isResponding={false} />,
      'en',
    );
    const labelEn = finishedEn.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(labelEn.querySelector('[data-turn-duration]')?.textContent).toBe(
      '6h 11m',
    );
    expect(labelEn.textContent).not.toContain('6h 11m 22s');
    expect(
      labelEn.closest('[role="button"]')?.getAttribute('aria-description'),
    ).toContain('6h 11m 22s');

    // Exact 3600s (and ceil-to-3600s) finished boundary stays continuous, and
    // 3601s drops the trailing second in the header while keeping it in aria-description.
    for (const [elapsedMs, expectedVisible, expectedDescription] of [
      [3_599_000, '59分59秒', '59分59秒'],
      [3_599_500, '1小时', '1小时'],
      [3_600_000, '1小时', '1小时'],
      [3_601_000, '1小时', '1小时1秒'],
    ] as const) {
      const boundaryMsgs: Message[] = [
        { id: 'u-b', role: 'user', content: 'Boundary', timestamp: 1_000_000 },
        {
          id: 'g-b',
          role: 'tool_group',
          content: '',
          timestamp: 1_001_000,
          tools: [makeTool('t-b', 'read_file')],
        },
        {
          id: 'a-b',
          role: 'assistant',
          content: 'Done',
          timestamp: 1_000_000 + elapsedMs,
        },
      ];
      const boundaryContainer = renderNode(
        <MessageList messages={boundaryMsgs} isResponding={false} />,
        'zh-CN',
      );
      const boundaryLabel = boundaryContainer.querySelector<HTMLElement>(
        `.${turnCollapseStyles.processedLabel}`,
      )!;
      expect(
        boundaryLabel.querySelector('[data-turn-duration]')?.textContent,
      ).toBe(expectedVisible);
      expect(
        boundaryLabel
          .closest('[role="button"]')
          ?.getAttribute('aria-description'),
      ).toContain(expectedDescription);
    }

    // Live turn crossing 3599s -> 3600s -> 3601s keeps ticking seconds past 1h.
    const liveCrossingStart = Date.now() - 3_599_000;
    const liveMessages: Message[] = [
      {
        id: 'u2',
        role: 'user',
        content: 'Run checks',
        timestamp: liveCrossingStart,
      },
      {
        id: 'g2',
        role: 'tool_group',
        content: '',
        timestamp: liveCrossingStart + 1000,
        tools: [makeTool('t2', 'run_shell_command')],
      },
    ];
    const liveZh = renderNode(
      <MessageList messages={liveMessages} isResponding={true} />,
      'zh-CN',
    );
    const liveLabel = liveZh.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(liveLabel.textContent).toContain('处理中');
    expect(
      liveLabel.querySelector('[data-turn-execution-mode="labeled"]')
        ?.textContent,
    ).toBe('命令 1');
    expect(liveLabel.querySelector('[data-turn-duration]')?.textContent).toBe(
      '59分59秒',
    );
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(liveLabel.querySelector('[data-turn-duration]')?.textContent).toBe(
      '1小时',
    );
    expect(liveLabel.textContent).not.toContain('1小时0秒');
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(liveLabel.querySelector('[data-turn-duration]')?.textContent).toBe(
      '1小时1秒',
    );
  });

  it('keeps seconds for completed turns under one hour', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: 'Check', timestamp: 1_000 },
      {
        id: 'g1',
        role: 'tool_group',
        content: '',
        timestamp: 2_000,
        tools: [makeTool('t1', 'read_file')],
      },
      {
        id: 'a1',
        role: 'assistant',
        content: 'Done',
        timestamp: 1_000 + (5 * 60 + 47) * 1000,
      },
    ];
    const container = renderNode(
      <MessageList messages={messages} isResponding={false} />,
      'zh-CN',
    );
    const label = container.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(label.textContent).toContain('5分47秒');
  });

  it('pins compact trajectory.turnSummary across all five locales', () => {
    const vars = { requests: 12, tools: 34, duration: '1h 2m' };
    const noReqVars = { tools: 1, duration: '—' };
    expect(getTranslator('en')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 req · 34 tools · 1h 2m',
    );
    expect(
      getTranslator('en')('trajectory.turnSummaryNoRequestsCompact', noReqVars),
    ).toBe('— · 1 tool · —');
    expect(getTranslator('zh-CN')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 请求 · 34 工具 · 1h 2m',
    );
    expect(
      getTranslator('zh-CN')(
        'trajectory.turnSummaryNoRequestsCompact',
        noReqVars,
      ),
    ).toBe('— · 1 工具 · —');
    expect(getTranslator('zh-TW')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 請求 · 34 工具 · 1h 2m',
    );
    expect(
      getTranslator('zh-TW')(
        'trajectory.turnSummaryNoRequestsCompact',
        noReqVars,
      ),
    ).toBe('— · 1 工具 · —');
    expect(getTranslator('ru')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 зап. · 34 инстр. · 1h 2m',
    );
    expect(
      getTranslator('ru')('trajectory.turnSummaryNoRequestsCompact', noReqVars),
    ).toBe('— · 1 инстр. · —');
    expect(getTranslator('ar')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 طلبات · 34 أدوات · 1h 2m',
    );
    expect(
      getTranslator('ar')('trajectory.turnSummaryNoRequestsCompact', noReqVars),
    ).toBe('— · 1 أدوات · —');
    expect(getTranslator('ja')('trajectory.turnSummaryCompact', vars)).toBe(
      '12 リクエスト · 34 ツール · 1h 2m',
    );
    expect(
      getTranslator('ja')('trajectory.turnSummaryNoRequestsCompact', noReqVars),
    ).toBe('— · 1 ツール · —');
  });

  it('declares narrow container wrapping, coarse-only touch height, and keeps trajectory turnSummary visible', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const collapseRoot = postcss.parse(
      readFileSync(resolve(dir, 'TurnCollapseRow.module.css'), 'utf8'),
    );
    const listRoot = postcss.parse(
      readFileSync(resolve(dir, 'MessageList.module.css'), 'utf8'),
    );
    const trajRoot = postcss.parse(
      readFileSync(
        resolve(dir, 'artifacts/TrajectoryPanel.module.css'),
        'utf8',
      ),
    );

    const hasAncestorAtRule = (
      node: postcss.ChildNode,
      name: string,
      paramsPattern: RegExp,
    ): boolean => {
      let current = node.parent;
      while (current) {
        if (
          current.type === 'atrule' &&
          current.name === name &&
          paramsPattern.test(current.params)
        ) {
          return true;
        }
        current = current.parent;
      }
      return false;
    };

    let hasTurnStatusContainer = false;
    listRoot.walkRules((rule) => {
      const selectors = rule.selector.split(',').map((s) => s.trim());
      if (!selectors.includes('.turnStatusRow')) return;
      const decls = new Map<string, string>();
      rule.walkDecls((d) => decls.set(d.prop, d.value));
      if (
        decls.get('container-name') === 'turn-status' &&
        decls.get('container-type') === 'inline-size'
      ) {
        hasTurnStatusContainer = true;
      }
    });
    expect(hasTurnStatusContainer).toBe(true);

    let hasNarrowTurnStatusQuery = false;
    collapseRoot.walkAtRules('container', (atRule) => {
      if (/turn-status\s*\(\s*max-width:\s*599px\s*\)/.test(atRule.params)) {
        hasNarrowTurnStatusQuery = true;
      }
    });
    expect(hasNarrowTurnStatusQuery).toBe(true);

    const coarseMinHeightTargets = new Set<string>();
    const nonCoarseMinHeightLeaks: string[] = [];
    const destructiveDecls: string[] = [];
    let processedLabelHasNowrap = false;
    const coarseTargetClasses = [
      '.collapseRowClickable',
      '.backgroundRoundRow',
    ];
    const nonCoarseGuardedClasses = [
      '.collapseRow',
      '.collapseRowClickable',
      '.backgroundRoundRow',
    ];
    const hasClassToken = (selector: string, cls: string) =>
      new RegExp(`${cls.replace('.', '\\.')}(?![\\w-])`).test(selector);

    collapseRoot.walkRules((rule) => {
      const selectors = rule.selector.split(',').map((s) => s.trim());
      const inCoarse = hasAncestorAtRule(
        rule,
        'media',
        /^(?!.*\bnot\b).*\(\s*pointer:\s*coarse\s*\)/i,
      );
      rule.walkDecls((decl) => {
        if (decl.value.includes('--destructive')) {
          destructiveDecls.push(
            `${rule.selector} { ${decl.prop}: ${decl.value} }`,
          );
        }
        if (
          decl.prop === 'white-space' &&
          decl.value.trim() === 'nowrap' &&
          selectors.some((s) => hasClassToken(s, '.processedLabel'))
        ) {
          processedLabelHasNowrap = true;
        }
        if (decl.prop !== 'min-height') return;
        if (inCoarse) {
          for (const cls of coarseTargetClasses) {
            if (
              selectors.includes(cls) &&
              /^(?:44px|2\.75rem)$/.test(decl.value.trim())
            ) {
              coarseMinHeightTargets.add(cls);
            }
          }
          return;
        }
        for (const cls of nonCoarseGuardedClasses) {
          if (selectors.some((s) => hasClassToken(s, cls))) {
            nonCoarseMinHeightLeaks.push(
              `${rule.selector} { min-height: ${decl.value} }`,
            );
          }
        }
      });
    });

    expect([...coarseMinHeightTargets].sort()).toEqual(
      [...coarseTargetClasses].sort(),
    );
    expect(nonCoarseMinHeightLeaks).toEqual([]);
    expect(destructiveDecls).toEqual([]);
    expect(processedLabelHasNowrap).toBe(false);

    let hidesNarrowTrajSummary = false;
    trajRoot.walkRules((rule) => {
      if (
        !hasAncestorAtRule(
          rule,
          'container',
          /trajectory\s*\(\s*max-width:\s*479px\s*\)/,
        )
      ) {
        return;
      }
      const selectors = rule.selector.split(',').map((s) => s.trim());
      if (!selectors.some((s) => s.includes('.turnSummary'))) return;
      rule.walkDecls('display', (decl) => {
        if (decl.value.trim() === 'none') {
          hidesNarrowTrajSummary = true;
        }
      });
    });
    expect(hidesNarrowTrajSummary).toBe(false);
  });
});
