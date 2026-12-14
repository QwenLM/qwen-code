// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, createContext, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ACPToolCall, Message } from '../adapters/types';
import { getTranslator, I18nProvider, type WebShellLanguage } from '../i18n';
import { TurnExecution } from './TurnExecution';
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
      '失败 1 次 · 编辑文件 1 次 · 执行命令 1 次 · 读取文件 1 次 · 搜索 1 次 · 智能体 1 个 · 更新任务清单 1 次 · 其他工具 1 次',
    );
    expect(
      execCn.querySelectorAll(`.${turnCollapseStyles.summaryItem}`),
    ).toHaveLength(8);
    expect(
      execCn.querySelectorAll(`.${turnCollapseStyles.itemSep}`),
    ).toHaveLength(7);

    const zhTw = renderNode(<TurnExecution tools={tools} />, 'zh-TW');
    const execTw = zhTw.querySelector('[data-turn-execution]')!;
    expect(execTw.textContent).toBe(
      '失敗 1 次 · 編輯檔案 1 次 · 執行命令 1 次 · 讀取檔案 1 次 · 搜尋 1 次 · 智慧體 1 個 · 更新任務清單 1 次 · 其他工具 1 次',
    );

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
    expect(stats).toHaveLength(8);
    expect(stats[0]?.getAttribute('data-turn-stat')).toBe('failed');
    expect(stats[0]?.getAttribute('aria-label')).toBe('失败 1 次');
    expect(stats[0]?.textContent).toBe('1');
    expect(stats[5]?.getAttribute('data-turn-stat')).toBe('ranAgents');
    expect(stats[5]?.getAttribute('aria-label')).toBe('智能体 1 个');
    expect(stats[7]?.getAttribute('data-turn-stat')).toBe('otherTools');
    expect(stats[7]?.getAttribute('aria-label')).toBe('其他工具 1 次');
  });

  it('switches MessageList turn headers to compact icon-plus-count + right duration + cache-percent layout below 640px', () => {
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
      const label = container.querySelector<HTMLElement>(
        `.${turnCollapseStyles.processedLabel}`,
      )!;
      expect(
        label.querySelector('[data-turn-execution-mode="icons"]'),
      ).not.toBeNull();
      expect(label.querySelector('[data-turn-duration]')?.textContent).toBe(
        '6小时11分',
      );
      const metrics = label.querySelector(
        `.${turnCollapseStyles.summaryMetrics}`,
      )!;
      expect(metrics.textContent).toBe(
        '↑337.4M (98% 缓存) ↓921.5k · 思考 1 次',
      );
      expect(metrics.textContent).not.toContain('331.0M');
      expect(label.title).toContain('6小时11分22秒');
      expect(label.title).toContain('331.0M 缓存, 98%');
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
    expect(labelZh.textContent).toContain('6小时11分');
    expect(labelZh.textContent).not.toContain('6小时11分22秒');
    expect(labelZh.title).toContain('6小时11分22秒');
    expect(
      labelZh.querySelector(`.${turnCollapseStyles.metricsLeadSep}`)
        ?.textContent,
    ).toBe(' · ');
    expect(
      labelZh.querySelectorAll(
        `.${turnCollapseStyles.summaryMetrics} .${turnCollapseStyles.summaryItem}`,
      ).length,
    ).toBe(2);

    const finishedEn = renderNode(
      <MessageList messages={longFinishedMessages} isResponding={false} />,
      'en',
    );
    const labelEn = finishedEn.querySelector<HTMLElement>(
      `.${turnCollapseStyles.processedLabel}`,
    )!;
    expect(labelEn.textContent).toContain('6h 11m');
    expect(labelEn.textContent).not.toContain('6h 11m 22s');
    expect(labelEn.title).toContain('6h 11m 22s');

    // Exact 3600s (and ceil-to-3600s) finished boundary stays continuous, and
    // 3601s drops the trailing second in the header while keeping it in title.
    for (const [elapsedMs, expectedVisible, expectedTitle] of [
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
        boundaryLabel.querySelector(`.${turnCollapseStyles.summaryMetrics}`)
          ?.textContent,
      ).toBe(` · ${expectedVisible}`);
      expect(boundaryLabel.title).toContain(expectedTitle);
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
    expect(liveLabel.textContent).toContain('处理中 59分59秒');
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(liveLabel.textContent).toContain('处理中 1小时');
    expect(liveLabel.textContent).not.toContain('处理中 1小时0秒');
    act(() => {
      vi.advanceTimersByTime(1_000);
    });
    expect(liveLabel.textContent).toContain('处理中 1小时1秒');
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
  });

  it('declares narrow container wrapping, coarse touch height, and keeps trajectory turnSummary visible', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const collapseCss = readFileSync(
      resolve(dir, 'TurnCollapseRow.module.css'),
      'utf8',
    );
    const listCss = readFileSync(
      resolve(dir, 'MessageList.module.css'),
      'utf8',
    );
    const trajCss = readFileSync(
      resolve(dir, 'artifacts/TrajectoryPanel.module.css'),
      'utf8',
    );

    expect(listCss).toContain('container-name: turn-status;');
    expect(collapseCss).toContain('@container turn-status (max-width: 599px)');
    const coarseStart = collapseCss.search(
      /@media\s*\(pointer:\s*coarse\)\s*\{/,
    );
    expect(coarseStart).toBeGreaterThanOrEqual(0);
    const openBrace = collapseCss.indexOf('{', coarseStart);
    let depth = 0;
    let coarseEnd = -1;
    for (let i = openBrace; i < collapseCss.length; i++) {
      if (collapseCss[i] === '{') depth++;
      else if (collapseCss[i] === '}') {
        depth--;
        if (depth === 0) {
          coarseEnd = i;
          break;
        }
      }
    }
    expect(coarseEnd).toBeGreaterThan(openBrace);
    const coarseBlock = collapseCss.slice(openBrace + 1, coarseEnd);
    for (const selector of [
      '\\.collapseRowClickable',
      '\\.backgroundRoundRow',
    ]) {
      expect(coarseBlock).toMatch(
        new RegExp(
          `${selector}[^{]*\\{[^}]*min-height:\\s*(?:44px|2\\.75rem)\\s*;`,
        ),
      );
    }
    expect(collapseCss).not.toMatch(
      /\.processedLabel\s*\{[^}]*white-space:\s*nowrap/,
    );
    expect(trajCss).not.toMatch(
      /@container\s+trajectory\s*\(max-width:\s*479px\)[\s\S]*?\.turnSummary\s*\{[^}]*display:\s*none/,
    );
  });
});
