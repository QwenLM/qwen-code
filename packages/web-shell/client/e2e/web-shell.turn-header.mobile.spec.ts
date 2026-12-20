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
  await expect(metrics).toHaveCount(0);
  const tokenMetric = toggle.locator('[data-turn-token-metric]');
  await expect(tokenMetric).toHaveText('↑337.4M (98%) ↓921.5k');
  await expect(tokenMetric).not.toContainText('缓存');
  await expect(toggle).not.toContainText('思考');
  await expect(label).toHaveAttribute('title', /6小时11分22秒/);
  await expect(label).toHaveAttribute('title', /331\.0M 缓存, 98%/);
  await expect(label).toHaveAttribute('title', /思考 1 次/);
  await expect(toggle).toHaveAttribute('aria-description', /6小时11分22秒/);
  await expect(toggle).toHaveAttribute('aria-description', /思考 1 次/);

  const collapsedGeometry = await toggle.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const labelEl = row.querySelector<HTMLElement>(
      '[class*="processedLabel"]',
    )!;
    const execEl = row.querySelector<HTMLElement>(
      '[data-turn-execution-mode="icons"]',
    )!;
    const durationEl = row.querySelector<HTMLElement>('[data-turn-duration]')!;
    const tokenEl = row.querySelector<HTMLElement>('[data-turn-token-metric]')!;
    const execRect = execEl.getBoundingClientRect();
    const durationRect = durationEl.getBoundingClientRect();
    const tokenRect = tokenEl.getBoundingClientRect();
    const itemOverflows = [
      ...row.querySelectorAll<HTMLElement>(
        '[data-turn-stat], [data-turn-token-metric]',
      ),
    ].filter(
      (el) => el.getBoundingClientRect().right > rowRect.right + 1,
    ).length;
    return {
      minHeight: getComputedStyle(row).minHeight,
      rowHeight: Math.round(rowRect.height * 10) / 10,
      rowRight: rowRect.right,
      labelOverflowPx: labelEl.scrollWidth - labelEl.clientWidth,
      execRight: execRect.right,
      durationLeft: durationRect.left,
      durationRight: durationRect.right,
      durationTop: durationRect.top,
      execTop: execRect.top,
      execBottom: execRect.bottom,
      tokenTop: tokenRect.top,
      tokenRight: tokenRect.right,
      itemOverflows,
    };
  });

  expect(collapsedGeometry.minHeight).toBe('44px');
  expect(collapsedGeometry.labelOverflowPx).toBeLessThanOrEqual(1);
  expect(collapsedGeometry.itemOverflows).toBe(0);
  expect(collapsedGeometry.execRight).toBeLessThanOrEqual(
    collapsedGeometry.durationLeft + 1,
  );
  expect(collapsedGeometry.durationRight).toBeLessThanOrEqual(
    collapsedGeometry.rowRight + 1,
  );
  expect(
    Math.abs(collapsedGeometry.durationTop - collapsedGeometry.execTop),
  ).toBeLessThanOrEqual(4);
  // Six tool kinds plus the token metric exceed the narrow first line, so the
  // token metric wraps inside the left column while duration stays top-right.
  expect(collapsedGeometry.tokenRight).toBeLessThanOrEqual(
    collapsedGeometry.rowRight + 1,
  );
  expect(collapsedGeometry.tokenTop).toBeGreaterThanOrEqual(
    collapsedGeometry.execTop - 1,
  );
  expect(collapsedGeometry.rowHeight).toBeGreaterThanOrEqual(43.5);
  expect(collapsedGeometry.rowHeight).toBeLessThanOrEqual(70);

  await toggle.click();
  const expandedToggle = page.getByRole('button', {
    name: '折叠步骤',
    exact: true,
  });
  await expect(expandedToggle).toBeVisible();
  await expect(expandedToggle.locator('[class*="summaryMetrics"]')).toHaveCount(
    0,
  );
  await expect(expandedToggle.locator('[data-turn-token-metric]')).toHaveText(
    '↑337.4M (98%) ↓921.5k',
  );

  const expandedGeometry = await expandedToggle.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const tokenEl = row.querySelector<HTMLElement>('[data-turn-token-metric]')!;
    const tokenRect = tokenEl.getBoundingClientRect();
    return {
      rowHeight: Math.round(rowRect.height * 10) / 10,
      rowRight: rowRect.right,
      tokenRight: tokenRect.right,
    };
  });

  expect(expandedGeometry.tokenRight).toBeLessThanOrEqual(
    expandedGeometry.rowRight + 1,
  );
  expect(expandedGeometry.rowHeight).toBeGreaterThanOrEqual(43.5);
  expect(expandedGeometry.rowHeight).toBeLessThanOrEqual(70);

  await expandedToggle.click();
  await expect(toggle).toBeVisible();
  await expect(metrics).toHaveCount(0);

  await page.screenshot({
    path: testInfo.outputPath('turn-header-mobile-zh.png'),
    fullPage: false,
  });
});

test('live mobile turn header and described generic shell stay single-row on iPhone @smoke', async ({
  page,
}, testInfo) => {
  const now = Date.now();
  const firstTurnStart = now - 240_000;
  const liveTurnStart = now - 128_000;
  const liveShellStart = now - 39_000;
  const events: DaemonEvent[] = [
    stampedUpdate(1, firstTurnStart, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '检查上一轮产物状态' },
    }),
    stampedUpdate(2, firstTurnStart + 1_000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Check git status first.' },
    }),
    stampedUpdate(3, firstTurnStart + 2_000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'prev-shell-1',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'git status' },
    }),
    stampedUpdate(4, firstTurnStart + 4_000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Verify build artifacts.' },
    }),
    stampedUpdate(5, firstTurnStart + 5_000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'prev-shell-2',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'ls dist' },
    }),
    stampedUpdate(6, firstTurnStart + 63_000, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: '已完成第一轮检查。' },
      _meta: {
        usage: {
          inputTokens: 154_200,
          cachedReadTokens: 134_100,
          outputTokens: 5_800,
        },
      },
    }),
    turnCompleteEvent('prev-turn', { id: 7 }),
    stampedUpdate(8, liveTurnStart, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: '查找打包产物里的磁盘告警文案' },
    }),
    stampedUpdate(9, liveTurnStart + 1_000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Inspecting built bundle.' },
    }),
    stampedUpdate(10, liveTurnStart + 2_000, {
      sessionUpdate: 'tool_call',
      toolCallId: 'live-shell-done',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'git rev-parse HEAD' },
    }),
    stampedUpdate(11, liveTurnStart + 3_000, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Searching bundle text.' },
    }),
    stampedUpdate(12, liveShellStart, {
      sessionUpdate: 'tool_call',
      toolCallId: 'live-shell-running',
      toolName: 'run_shell_command',
      title: 'run_shell_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: {
        description: '在 Web Shell 打包产物中查找磁盘告警文案与阈值提示',
        command: '(cd packages/web-shell && rg disk dist/)',
      },
    }),
  ];

  const scenario = createWebShellDaemonScenario({ events });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}?lang=en&theme=light`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const expandToggle = page.getByRole('button', {
    name: 'Expand steps',
    exact: true,
  });
  const collapseToggle = page.getByRole('button', {
    name: 'Collapse steps',
    exact: true,
  });
  await expect(expandToggle).toBeVisible();
  await expect(collapseToggle).toBeVisible();
  await expect(expandToggle.locator('[class*="summaryMetrics"]')).toHaveCount(
    0,
  );
  await expect(collapseToggle.locator('[class*="summaryMetrics"]')).toHaveCount(
    0,
  );
  await expect(expandToggle).not.toContainText('thoughts');
  await expect(collapseToggle).not.toContainText('thoughts');
  await expect(expandToggle.locator('[data-turn-token-metric]')).toHaveText(
    '↑154.2k (87%) ↓5.8k',
  );
  await expect(collapseToggle.locator('[data-turn-token-metric]')).toHaveCount(
    0,
  );

  const liveCommandButton = page.locator('button', {
    hasText: '在 Web Shell 打包产物中查找磁盘告警文案',
  });
  await expect(liveCommandButton).toBeVisible();
  await expect(liveCommandButton.locator('code')).toHaveCount(0);
  await expect(liveCommandButton.locator('time')).toBeVisible();

  const layout = await page.evaluate(() => {
    const expandRow = document.querySelector<HTMLElement>(
      '[role="button"][aria-label="Expand steps"]',
    )!;
    const collapseRow = document.querySelector<HTMLElement>(
      '[role="button"][aria-label="Collapse steps"]',
    )!;
    const liveBtn = [
      ...document.querySelectorAll<HTMLButtonElement>('button'),
    ].find((btn) =>
      btn.textContent?.includes('在 Web Shell 打包产物中查找磁盘告警文案'),
    )!;
    const liveTime = liveBtn.querySelector<HTMLElement>('time')!;
    const liveDesc = liveBtn.querySelector<HTMLElement>('bdi')!;
    const expandToken = expandRow.querySelector<HTMLElement>(
      '[data-turn-token-metric]',
    )!;
    const expandDuration = expandRow.querySelector<HTMLElement>(
      '[data-turn-duration]',
    )!;
    return {
      expandTokenDurationDelta: Math.abs(
        expandToken.getBoundingClientRect().top -
          expandDuration.getBoundingClientRect().top,
      ),
      expandHeight:
        Math.round(expandRow.getBoundingClientRect().height * 10) / 10,
      collapseHeight:
        Math.round(collapseRow.getBoundingClientRect().height * 10) / 10,
      liveBtnHeight:
        Math.round(liveBtn.getBoundingClientRect().height * 10) / 10,
      liveDescTimeDelta: Math.abs(
        liveDesc.getBoundingClientRect().top -
          liveTime.getBoundingClientRect().top,
      ),
    };
  });

  expect(layout.expandTokenDurationDelta).toBeLessThanOrEqual(4);
  expect(layout.expandHeight).toBeGreaterThanOrEqual(43.5);
  expect(layout.expandHeight).toBeLessThanOrEqual(46);
  expect(layout.collapseHeight).toBeGreaterThanOrEqual(43.5);
  expect(layout.collapseHeight).toBeLessThanOrEqual(46);
  expect(layout.liveBtnHeight).toBeLessThanOrEqual(28);
  expect(layout.liveDescTimeDelta).toBeLessThanOrEqual(4);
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
