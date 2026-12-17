import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';
import { routeManagedTrajectoryApi } from './managed-trajectory.fixtures';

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

function makeHeavyTurnEvents(baseTs: number): DaemonEvent[] {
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
  return events;
}

function makeShortTurnEvents(baseTs: number): DaemonEvent[] {
  // Single-row turn (no usage/thinking) whose natural content is ~34 px tall so
  // the >= 43.5 px rendered-height assertion isolates the coarse-pointer 44 px
  // min-height rule rather than two-row content height.
  return [
    stampedUpdate(1, baseTs, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '查看 git 状态' },
    }),
    stampedUpdate(2, baseTs + 1000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-short-1',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'other',
      status: 'completed',
      rawInput: {},
    }),
    stampedUpdate(3, baseTs + 3000, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '工作树干净。' },
    }),
    turnCompleteEvent('short-turn', { id: 4 }),
  ];
}

test('heavy Chinese turn header wraps cleanly without clipping on iPhone @smoke', async ({
  page,
}, testInfo) => {
  const baseTs = Date.UTC(2026, 11, 14, 1, 0, 0);
  const scenario = createWebShellDaemonScenario({
    events: makeHeavyTurnEvents(baseTs),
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

  const toggle = page.getByRole('button', { name: '展开步骤', exact: true });
  await expect(toggle).toBeVisible();

  const label = toggle.locator('[class*="processedLabel"]');
  const execution = toggle.locator('[data-turn-execution-mode="icons"]');
  const duration = toggle.locator('[data-turn-duration]');
  const metrics = toggle.locator('[class*="summaryMetrics"]');

  await expect(execution).toBeVisible();
  await expect(execution.locator('[data-turn-stat="failed"]')).toHaveCount(0);
  await expect(
    execution.locator('[data-turn-stat="ranCommands"]'),
  ).toHaveAttribute('aria-label', '执行命令 8 次');
  await expect(execution.locator('[data-turn-stat="ranCommands"]')).toHaveText(
    '8',
  );
  await expect(
    execution.locator('[data-turn-stat="ranAgents"]'),
  ).toHaveAttribute('aria-label', '智能体 2 个');
  await expect(
    execution.locator('[data-turn-stat="otherTools"]'),
  ).toHaveAttribute('aria-label', '其他工具 3 次');
  await expect(execution.locator('[data-turn-stat]')).toHaveCount(6);
  await expect(duration).toHaveText('6小时11分');
  await expect(metrics).toHaveText('↑337.4M (98% 缓存) ↓921.5k · 思考 1 次');
  await expect(label).toHaveAttribute('title', /6小时11分22秒/);
  await expect(label).toHaveAttribute('title', /331\.0M 缓存, 98%/);

  const geometry = await toggle.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const labelEl = row.querySelector<HTMLElement>(
      '[class*="processedLabel"]',
    )!;
    const execEl = row.querySelector<HTMLElement>(
      '[data-turn-execution-mode="icons"]',
    )!;
    const durationEl = row.querySelector<HTMLElement>('[data-turn-duration]')!;
    const metricsEl = row.querySelector<HTMLElement>(
      '[class*="summaryMetrics"]',
    )!;
    const execRect = execEl.getBoundingClientRect();
    const durationRect = durationEl.getBoundingClientRect();
    const metricsRect = metricsEl.getBoundingClientRect();
    const metricsLineHeight =
      parseFloat(getComputedStyle(metricsEl).lineHeight) || 16;
    const itemOverflows = [
      ...row.querySelectorAll<HTMLElement>(
        '[data-turn-stat], [class*="summaryItem"]',
      ),
    ].filter(
      (el) => el.getBoundingClientRect().right > rowRect.right + 1,
    ).length;
    return {
      minHeight: getComputedStyle(row).minHeight,
      rowHeight: Math.round(rowRect.height * 10) / 10,
      rowRight: rowRect.right,
      labelOverflowPx: labelEl.scrollWidth - labelEl.clientWidth,
      execBottom: execRect.bottom,
      execRight: execRect.right,
      durationLeft: durationRect.left,
      durationRight: durationRect.right,
      durationTop: durationRect.top,
      execTop: execRect.top,
      metricsTop: metricsRect.top,
      metricsHeight: metricsRect.height,
      metricsLines: Math.round(metricsRect.height / metricsLineHeight),
      metricsRight: metricsRect.right,
      itemOverflows,
    };
  });

  expect(geometry.minHeight).toBe('44px');
  expect(geometry.labelOverflowPx).toBeLessThanOrEqual(1);
  expect(geometry.itemOverflows).toBe(0);
  expect(geometry.execRight).toBeLessThanOrEqual(geometry.durationLeft + 1);
  expect(geometry.durationRight).toBeLessThanOrEqual(geometry.rowRight + 1);
  expect(Math.abs(geometry.durationTop - geometry.execTop)).toBeLessThanOrEqual(
    4,
  );
  expect(geometry.metricsRight).toBeLessThanOrEqual(geometry.rowRight + 1);
  expect(geometry.metricsTop).toBeGreaterThanOrEqual(geometry.execBottom - 1);
  expect(geometry.metricsLines).toBe(1);
  expect(geometry.rowHeight).toBeGreaterThanOrEqual(43.5);
  expect(geometry.rowHeight).toBeLessThanOrEqual(66);

  await page.screenshot({
    path: testInfo.outputPath('turn-header-mobile-zh.png'),
    fullPage: false,
  });
});

test('short single-row turn header keeps 44px coarse-pointer touch height on iPhone @smoke', async ({
  page,
}, testInfo) => {
  const baseTs = Date.UTC(2026, 11, 14, 7, 12, 22);
  const scenario = createWebShellDaemonScenario({
    events: makeShortTurnEvents(baseTs),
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

  const shortToggle = page.getByRole('button', {
    name: '展开步骤',
    exact: true,
  });
  await expect(shortToggle).toBeVisible();
  await expect(
    shortToggle.locator('[data-turn-stat="ranCommands"]'),
  ).toHaveAttribute('aria-label', '执行命令 1 次');
  await expect(
    shortToggle.locator('[data-turn-stat="ranCommands"]'),
  ).toHaveText('1');
  await expect(shortToggle.locator('[data-turn-duration]')).toHaveText('3秒');

  const shortGeometry = await shortToggle.evaluate((row) => ({
    minHeight: getComputedStyle(row).minHeight,
    rowHeight: Math.round(row.getBoundingClientRect().height * 10) / 10,
    overflowPx:
      row.querySelector<HTMLElement>('[class*="processedLabel"]')!.scrollWidth -
      row.querySelector<HTMLElement>('[class*="processedLabel"]')!.clientWidth,
    hasSummaryMetrics: row.querySelector('[class*="summaryMetrics"]') !== null,
  }));
  expect(shortGeometry.hasSummaryMetrics).toBe(false);
  expect(shortGeometry.overflowPx).toBeLessThanOrEqual(1);
  expect(shortGeometry.minHeight).toBe('44px');
  expect(shortGeometry.rowHeight).toBeGreaterThanOrEqual(43.5);
  expect(shortGeometry.rowHeight).toBeLessThanOrEqual(46);

  await page.screenshot({
    path: testInfo.outputPath('short-turn-header-mobile-zh.png'),
    fullPage: false,
  });
});

test('trajectory turn header stays visible with compact summary on mobile @smoke', async ({
  page,
}) => {
  const unexpected = await routeManagedTrajectoryApi(page);
  await page.goto('/e2e/fixtures/managed-trajectory.html?session=s1');
  const turnHeader = page.getByTestId('trajectory-turn').first();
  await expect(turnHeader).toBeVisible();

  const summary = turnHeader.locator('[class*="turnSummary"]');
  await expect(summary).toBeVisible();
  const info = await summary.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const rowRect = el.parentElement!.getBoundingClientRect();
    return {
      display: getComputedStyle(el).display,
      width: rect.width,
      right: rect.right,
      rowRight: rowRect.right,
      text: el.textContent ?? '',
      title: el.getAttribute('title') ?? '',
    };
  });

  expect(info.display).not.toBe('none');
  expect(info.width).toBeGreaterThan(20);
  expect(info.right).toBeLessThanOrEqual(info.rowRight + 1);
  expect(info.text).not.toContain('main model total');
  expect(info.title).toContain('main model total');
  expect(unexpected).toEqual([]);
});
