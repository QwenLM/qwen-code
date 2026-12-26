/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

function stampedUpdate(
  id: number,
  timestamp: number,
  update: Record<string, unknown>,
): DaemonEvent {
  return {
    id,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        ...update,
        _meta: {
          ...((update['_meta'] as Record<string, unknown> | undefined) ?? {}),
          timestamp,
        },
      },
    },
  };
}

function makeHeavyDesktopTurnEvents(baseTs: number): DaemonEvent[] {
  const events: DaemonEvent[] = [];
  let id = 1;
  events.push(
    stampedUpdate(id++, baseTs, {
      sessionUpdate: 'user_message_chunk',
      content: {
        type: 'text',
        text: '处理评论和CI报错和冲突，然后对当前PR做多轮审计和本地真实环境验证',
      },
    }),
  );
  events.push(
    stampedUpdate(id++, baseTs + 1000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Checking review feedback and CI logs.' },
    }),
  );

  const calls: Array<{
    name: string;
    count: number;
    status: 'completed' | 'failed';
  }> = [
    { name: 'run_shell_command', count: 3, status: 'failed' },
    { name: 'edit', count: 4, status: 'completed' },
    { name: 'run_shell_command', count: 5, status: 'completed' },
    { name: 'read_file', count: 6, status: 'completed' },
    { name: 'grep_search', count: 4, status: 'completed' },
    { name: 'agent', count: 2, status: 'completed' },
    { name: 'monitor', count: 3, status: 'completed' },
  ];

  let seq = 0;
  for (const spec of calls) {
    for (let i = 0; i < spec.count; i++) {
      seq++;
      events.push(
        stampedUpdate(id++, baseTs + 2000 + seq * 100, {
          sessionUpdate: 'tool_call',
          toolCallId: `call-${seq}`,
          toolName: spec.name,
          title: spec.name,
          kind: 'other',
          status: spec.status,
          rawInput: {},
        }),
      );
    }
  }

  const endTs = baseTs + (6 * 3600 + 11 * 60 + 22) * 1000;
  events.push(
    stampedUpdate(id++, endTs, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '所有评论、CI 和本地验证都已处理完成。' },
      _meta: {
        usage: {
          inputTokens: 337_400_000,
          cachedReadTokens: 331_000_000,
          outputTokens: 921_500,
        },
      },
    }),
  );
  events.push(turnCompleteEvent('heavy-turn', { id: id++ }));

  const editTs = endTs + 10_000;
  events.push(
    stampedUpdate(id++, editTs, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '更新报告文档' },
    }),
  );
  events.push(
    stampedUpdate(id++, editTs + 1000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-single-edit',
      toolName: 'edit',
      title: 'edit',
      kind: 'edit',
      status: 'completed',
      rawInput: {
        file_path:
          '/work/very-long-architecture-report-summary-specification-document-2026.md',
      },
    }),
  );
  events.push(
    stampedUpdate(id++, editTs + 3000, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '已更新报告文档。' },
    }),
  );
  events.push(turnCompleteEvent('single-edit-turn', { id: id++ }));
  return events;
}

test('desktop turn header uses single-row action summaries and scopes hover tooltip to +N overflow @smoke', async ({
  page,
}, testInfo) => {
  const baseTs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const scenario = createWebShellDaemonScenario({
    events: makeHeavyDesktopTurnEvents(baseTs),
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}?lang=zh-CN&theme=light`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const toggles = page.getByRole('button', { name: '展开步骤', exact: true });
  await expect(toggles).toHaveCount(2);

  const heavyToggle = toggles.nth(0);
  const execution = heavyToggle.locator('[data-turn-execution-mode="labeled"]');
  const moreBadge = heavyToggle.locator('[data-turn-more-kinds]');
  const tokenMetric = heavyToggle.locator('[data-turn-token-metric]');
  const duration = heavyToggle.locator('[data-turn-duration]');

  await expect(execution).toBeVisible();
  await expect(execution.locator('[data-turn-stat="failed"]')).toHaveCount(0);
  await expect(execution.locator('[data-turn-stat]')).toHaveCount(3);
  await expect(execution).toHaveText('编辑 4 命令 8 读取 6 +3');
  await expect(
    execution.locator('[data-turn-stat="ranCommands"]'),
  ).toHaveAttribute('aria-label', '执行命令 8 次');
  await expect(execution.locator('svg')).toHaveCount(3);
  await expect(tokenMetric).toHaveText('↑337.4M (98%) ↓921.5k');
  await expect(duration).toHaveText('6小时11分');
  await expect(heavyToggle.locator('[class*="summaryMetrics"]')).toHaveCount(0);
  await expect(heavyToggle).not.toContainText('331.0M');
  await expect(heavyToggle).not.toContainText('思考');

  // Native title attributes must not repeat the row summary on desktop.
  await expect(heavyToggle).not.toHaveAttribute('title', /.+/);
  await expect(
    heavyToggle.locator('[class*="processedLabel"]'),
  ).not.toHaveAttribute('title', /.+/);
  await expect(
    execution.locator('[data-turn-stat="ranCommands"]'),
  ).not.toHaveAttribute('title', /.+/);
  await expect(moreBadge).not.toHaveAttribute('title', /.+/);

  const geometry = await heavyToggle.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const execEl = row.querySelector<HTMLElement>(
      '[data-turn-execution-mode="labeled"]',
    )!;
    const moreEl = row.querySelector<HTMLElement>('[data-turn-more-kinds]')!;
    const tokenEl = row.querySelector<HTMLElement>('[data-turn-token-metric]')!;
    const durationEl = row.querySelector<HTMLElement>('[data-turn-duration]')!;
    const execRect = execEl.getBoundingClientRect();
    const moreRect = moreEl.getBoundingClientRect();
    const tokenRect = tokenEl.getBoundingClientRect();
    const durationRect = durationEl.getBoundingClientRect();
    return {
      rowHeight: Math.round(rowRect.height * 10) / 10,
      rowWidth: Math.round(rowRect.width * 10) / 10,
      execWidth: Math.round(execRect.width * 10) / 10,
      execTop: execRect.top,
      execRight: execRect.right,
      moreCenterX: moreRect.left + moreRect.width / 2,
      tokenTop: tokenRect.top,
      tokenLeft: tokenRect.left,
      durationTop: durationRect.top,
      durationRight: durationRect.right,
      rowRight: rowRect.right,
    };
  });
  expect(geometry.rowHeight).toBeLessThanOrEqual(44);
  expect(Math.abs(geometry.tokenTop - geometry.execTop)).toBeLessThanOrEqual(4);
  expect(Math.abs(geometry.durationTop - geometry.execTop)).toBeLessThanOrEqual(
    4,
  );
  expect(geometry.execWidth).toBeLessThan(geometry.rowWidth * 0.65);
  expect(geometry.tokenLeft).toBeGreaterThan(geometry.execRight + 8);
  expect(
    Math.abs(geometry.rowRight - geometry.durationRight),
  ).toBeLessThanOrEqual(2);

  // Hovering visible action stats or right-aligned metrics must NOT open any tooltip.
  const tooltip = page.locator('[data-turn-summary-tooltip]');
  await execution.locator('[data-turn-stat="editedFiles"]').hover();
  await page.waitForTimeout(300);
  await expect(tooltip).toHaveCount(0);
  await tokenMetric.hover();
  await page.waitForTimeout(300);
  await expect(tooltip).toHaveCount(0);

  // Hovering +3 opens a single-line tooltip containing ONLY the hidden categories.
  const tooltipText = tooltip.locator(':scope > span').first();
  await moreBadge.hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltipText).toHaveText('搜索 4 · 智能体 2 · 其他工具 3');
  const tooltipGeometry = await tooltip.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const textEl = el.querySelector<HTMLElement>(':scope > span')!;
    const range = document.createRange();
    range.selectNodeContents(textEl);
    return {
      centerX: rect.left + rect.width / 2,
      height: Math.round(rect.height * 10) / 10,
      lineCount: range.getClientRects().length,
    };
  });
  expect(tooltipGeometry.lineCount).toBe(1);
  expect(tooltipGeometry.height).toBeLessThanOrEqual(36);
  expect(
    Math.abs(tooltipGeometry.centerX - geometry.moreCenterX),
  ).toBeLessThanOrEqual(32);

  // Clicking still expands and collapses steps cleanly.
  await execution.locator('[data-turn-stat="editedFiles"]').click();
  await expect(
    page.getByRole('button', { name: '折叠步骤', exact: true }),
  ).toHaveCount(1);
  await page.getByRole('button', { name: '折叠步骤', exact: true }).click();
  await expect(toggles).toHaveCount(2);

  // Pointer click leaves focus on the toggle without sticking the tooltip open;
  // genuine forward Tab traversal activates :focus-visible and opens the +3 tooltip.
  await page.mouse.move(0, 0);
  await expect(tooltip).toHaveCount(0);
  await expect(heavyToggle).toHaveAttribute(
    'aria-description',
    /6小时11分22秒.*↑337\.4M.*思考 1 次/,
  );
  await heavyToggle.evaluate((el) => {
    const focusables = [
      ...document.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ].filter((node) => {
      const style = window.getComputedStyle(node);
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        node.getBoundingClientRect().width > 0
      );
    });
    const idx = focusables.indexOf(el as HTMLElement);
    if (idx > 0) focusables[idx - 1]!.focus();
  });
  await page.keyboard.press('Tab');
  await expect(heavyToggle).toBeFocused();
  await expect(tooltip).toBeVisible();
  await expect(tooltipText).toHaveText('搜索 4 · 智能体 2 · 其他工具 3');
  await page.keyboard.press('Escape');
  await expect(tooltip).toHaveCount(0);

  // Second turn: single-file edit keeps icon + filename + right-aligned duration on one line,
  // opens no rich tooltip, and sets native title only when the filename actually truncates.
  const editToggle = toggles.nth(1);
  const editStat = editToggle.locator('[data-turn-stat="editedFiles"]');
  const editName = editStat.locator('[class*="editName"]');
  const longEditLabel =
    '编辑文件 very-long-architecture-report-summary-specification-document-2026.md';
  await expect(editStat).toHaveText(longEditLabel);
  await expect(editStat.locator('svg')).toHaveCount(1);
  await expect(editStat).toHaveAttribute('aria-label', longEditLabel);
  await expect(editToggle.locator('[data-turn-duration]')).toHaveText('3秒');
  await editName.hover();
  await page.waitForTimeout(300);
  await expect(tooltip).toHaveCount(0);
  await expect(editName).not.toHaveAttribute('title', /.+/);
  await page.mouse.move(0, 0);

  const list = page.locator('[data-web-shell-message-list]');
  await list.evaluate((el) => (el.style.width = '520px'));
  const compact = heavyToggle.locator('[data-turn-execution-mode="compact"]');
  await expect(compact).toHaveText('编辑 4 命令 8 +4');
  await expect(compact.locator('svg')).toHaveCount(2);
  await expect(tokenMetric).toBeVisible();
  await expect(duration).toBeVisible();
  await expect(compact).toBeVisible();
  await expect
    .poll(async () => (await heavyToggle.boundingBox())?.height)
    .toBeLessThanOrEqual(44);
  await compact.locator('[data-turn-more-kinds]').hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltipText).toHaveText(
    '读取 6 · 搜索 4 · 智能体 2 · 其他工具 3',
  );
  await page.mouse.move(0, 0);

  // At 520px compact desktop width the long filename truncates, so hovering reveals native title.
  await expect(editStat).toHaveAttribute('data-turn-execution-mode', 'compact');
  await editName.hover();
  await expect(editName).toHaveAttribute('title', longEditLabel);
  await page.mouse.move(0, 0);

  await list.evaluate((el) => el.style.removeProperty('width'));
  await expect(execution).toBeVisible();
  await editName.hover();
  await expect(editName).not.toHaveAttribute('title', /.+/);
});

test('expanding completed steps at the bottom keeps the summary in place', async ({
  page,
  baseURL,
}) => {
  const chunk = (id: number, sessionUpdate: string, text: string) =>
    stampedUpdate(id, 1_800_000_000_000 + id * 1000, {
      sessionUpdate,
      content: { type: 'text', text },
    });
  const events = [
    chunk(1, 'user_message_chunk', 'Review the report'),
    chunk(2, 'agent_message_chunk', 'Earlier findings.\n\n'.repeat(25)),
    turnCompleteEvent('previous', { id: 3 }),
    chunk(4, 'user_message_chunk', 'Check the file'),
    chunk(5, 'agent_message_chunk', 'Intermediate findings.\n\n'.repeat(8)),
    stampedUpdate(6, 1_800_000_006_000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'read',
      toolName: 'read_file',
      title: 'read_file',
      status: 'completed',
      kind: 'read',
    }),
    chunk(7, 'agent_message_chunk', 'Final answer.'),
    turnCompleteEvent('latest', { id: 8 }),
  ];
  const scenario = createWebShellDaemonScenario({ events });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?lang=zh-CN`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );

  const list = page.locator('[data-web-shell-message-list]');
  const toggle = page
    .getByRole('button', { name: '展开步骤', exact: true })
    .last();
  await expect(toggle).toBeInViewport();
  await expect
    .poll(() =>
      list.evaluate(
        (el) =>
          el.scrollTop > 0 &&
          Math.abs(el.scrollHeight - el.clientHeight - el.scrollTop) <= 1,
      ),
    )
    .toBe(true);
  const top = (await toggle.boundingBox())!.y;
  await toggle.click();
  const expanded = page.getByRole('button', { name: '折叠步骤', exact: true });
  await expect(expanded).toBeVisible();
  // Sample across the disclosure and resize callbacks, including intermediate paints.
  const maxDrift = await expanded.evaluate(async (el, before) => {
    let drift = 0;
    for (let frame = 0; frame < 24; frame++) {
      await new Promise(requestAnimationFrame);
      drift = Math.max(
        drift,
        Math.abs(el.getBoundingClientRect().top - before),
      );
    }
    return drift;
  }, top);
  expect(maxDrift).toBeLessThanOrEqual(2);
});

test('live desktop turn header shows labeled icons with right-aligned duration', async ({
  page,
  baseURL,
}) => {
  const scenario = createWebShellDaemonScenario({});
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?lang=en&theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: 0,
    }),
  );

  const editor = page.locator('[contenteditable="true"]').first();
  await editor.click();
  await editor.fill('Run test suite');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);

  const baseTs = Date.now();
  await daemon.sendEvent(
    stampedUpdate(1, baseTs + 100, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Running command.' },
    }),
  );
  await daemon.sendEvent(
    stampedUpdate(2, baseTs + 200, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-live-cmd',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'other',
      status: 'completed',
      rawInput: {},
    }),
  );
  await daemon.sendEvent(
    stampedUpdate(3, baseTs + 300, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-live-read',
      toolName: 'read_file',
      title: 'read_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: {},
    }),
  );

  const toggle = page.getByRole('button', {
    name: 'Collapse steps',
    exact: true,
  });
  await expect(toggle).toBeVisible();
  const execution = toggle.locator('[data-turn-execution-mode="labeled"]');
  const duration = toggle.locator('[data-turn-duration]');
  await expect(toggle).toContainText('Processing');
  await expect(execution).toHaveText('1 command');
  await expect(execution.locator('svg')).toHaveCount(1);
  await expect(duration).toBeVisible();

  const geometry = await toggle.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const execRect = row
      .querySelector<HTMLElement>('[data-turn-execution-mode="labeled"]')!
      .getBoundingClientRect();
    const durationRect = row
      .querySelector<HTMLElement>('[data-turn-duration]')!
      .getBoundingClientRect();
    return {
      rowHeight: rowRect.height,
      execTop: execRect.top,
      execRight: execRect.right,
      durationTop: durationRect.top,
      durationLeft: durationRect.left,
      durationRight: durationRect.right,
      rowRight: rowRect.right,
    };
  });
  expect(geometry.rowHeight).toBeLessThanOrEqual(44);
  expect(Math.abs(geometry.durationTop - geometry.execTop)).toBeLessThanOrEqual(
    4,
  );
  expect(geometry.durationLeft).toBeGreaterThan(geometry.execRight + 8);
  expect(
    Math.abs(geometry.rowRight - geometry.durationRight),
  ).toBeLessThanOrEqual(2);
});
