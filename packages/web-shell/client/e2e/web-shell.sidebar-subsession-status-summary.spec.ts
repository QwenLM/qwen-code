/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { expect, test, type Locator, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';

function makeSession(
  sessionId: string,
  displayName: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: WORKSPACE_CWD,
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T00:00:00.000Z',
    displayName,
    clientCount: 0,
    hasActivePrompt: false,
    ...patch,
  };
}

function buildFleetSessions(): DaemonSessionSummary[] {
  const mixedParent = makeSession(
    'parent-mixed',
    '修复 Web Shell 工作树选择逻辑',
    {
      hasActivePrompt: true,
      updatedAt: '2026-12-30T12:00:00.000Z',
    },
  );
  const mixedChildren: DaemonSessionSummary[] = Array.from(
    { length: 62 },
    (_, i) => {
      const stamp = new Date(Date.UTC(2026, 11, 30, 11, 59 - i)).toISOString();
      if (i < 5) {
        return makeSession(`mixed-running-${i}`, `P${i + 1} · 运行中子任务`, {
          parentSessionId: 'parent-mixed',
          hasActivePrompt: true,
          updatedAt: stamp,
        });
      }
      if (i === 5) {
        return makeSession('mixed-approval', 'P6 · 等待审批子任务', {
          parentSessionId: 'parent-mixed',
          isWaitingForPermission: true,
          updatedAt: stamp,
        });
      }
      if (i === 6) {
        return makeSession('mixed-input', 'P7 · 等待用户输入子任务', {
          parentSessionId: 'parent-mixed',
          isWaitingForUserQuestion: true,
          updatedAt: stamp,
        });
      }
      if (i === 7) {
        return makeSession('mixed-error', 'P8 · 执行异常子任务', {
          parentSessionId: 'parent-mixed',
          hasTurnError: true,
          updatedAt: stamp,
        });
      }
      return makeSession(`mixed-idle-${i}`, `P${i + 1} · 空闲子任务`, {
        parentSessionId: 'parent-mixed',
        updatedAt: stamp,
      });
    },
  );

  const runningParentIdleChildren = makeSession(
    'parent-running-idle-children',
    '运行中父会话（全空闲子任务）',
    {
      hasActivePrompt: true,
      updatedAt: '2026-12-30T11:30:00.000Z',
    },
  );
  const idleChildrenA = Array.from({ length: 12 }, (_, i) =>
    makeSession(`idle-a-${i}`, `Idle A ${i}`, {
      parentSessionId: 'parent-running-idle-children',
      updatedAt: '2026-12-30T11:20:00.000Z',
    }),
  );

  const quietParentIdleChildren = makeSession(
    'parent-quiet-idle-children',
    '空闲父会话（全空闲子任务）',
    {
      updatedAt: '2026-12-30T11:00:00.000Z',
    },
  );
  const idleChildrenB = Array.from({ length: 8 }, (_, i) =>
    makeSession(`idle-b-${i}`, `Idle B ${i}`, {
      parentSessionId: 'parent-quiet-idle-children',
      updatedAt: '2026-12-30T10:50:00.000Z',
    }),
  );

  const runningOnlyParent = makeSession(
    'parent-running-only',
    '纯运行批次父会话',
    {
      updatedAt: '2026-12-30T10:30:00.000Z',
    },
  );
  const runningOnlyChildren = Array.from({ length: 10 }, (_, i) =>
    makeSession(`run-only-${i}`, `Batch worker ${i}`, {
      parentSessionId: 'parent-running-only',
      hasActivePrompt: i < 4,
      updatedAt: '2026-12-30T10:25:00.000Z',
    }),
  );

  return [
    mixedParent,
    ...mixedChildren,
    runningParentIdleChildren,
    ...idleChildrenA,
    quietParentIdleChildren,
    ...idleChildrenB,
    runningOnlyParent,
    ...runningOnlyChildren,
  ];
}

async function openFleetSidebar(
  page: Page,
  baseURL: string,
  theme: 'dark' | 'light',
  expandedParentIds: readonly string[] = [],
) {
  await page.addInitScript(
    ({
      selectedTheme,
      expanded,
    }: {
      selectedTheme: 'dark' | 'light';
      expanded: readonly string[];
    }) => {
      window.localStorage.setItem('qwen-code-web-shell-theme', selectedTheme);
      window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
      window.localStorage.setItem(
        'qwen.web-shell.sidebar.session-tree-expanded:primary',
        JSON.stringify(expanded),
      );
    },
    { selectedTheme: theme, expanded: expandedParentIds },
  );
  const scenario = createWebShellDaemonScenario({
    sessions: buildFleetSessions(),
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto('/?language=zh-CN&instanceId=host&instanceType=dsw');

  const workspaceButton = page
    .locator('button')
    .filter({ hasText: 'qwen-web-shell-e2e' })
    .first();
  await workspaceButton.waitFor({ timeout: 30_000 });
  if ((await workspaceButton.getAttribute('aria-expanded')) !== 'true') {
    await workspaceButton.click();
  }
  const mixedRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: '修复 Web Shell 工作树选择逻辑' })
    .first();
  await mixedRow.waitFor({ timeout: 30_000 });
  return mixedRow;
}

async function measureSegmentContrasts(toggle: Locator) {
  return toggle.evaluate((button) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d')!;
    const parseRgb = (raw: string): [number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = raw;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0];
    };
    const luminance = ([r, g, b]: [number, number, number]) => {
      const lin = (v: number) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const ratio = (
      fg: [number, number, number],
      bg: [number, number, number],
    ) => {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const bg = parseRgb(getComputedStyle(button).backgroundColor);
    const results: Record<string, number> = {};
    for (const seg of button.querySelectorAll<HTMLElement>(
      '[data-child-status-segment]',
    )) {
      const kind = seg.getAttribute('data-child-status-segment')!;
      results[kind] = ratio(parseRgb(getComputedStyle(seg).color), bg);
    }
    const total = button.querySelector<HTMLElement>('[data-child-total]');
    if (total) {
      results['total'] = ratio(parseRgb(getComputedStyle(total).color), bg);
    }
    return results;
  });
}

test('keeps multi-status rollup across expand/collapse, separates parent status, adapts on narrow widths, meets AA contrast, and shows hover breakdown', async ({
  page,
  baseURL,
}) => {
  const captureDir = process.env['CAPTURE_SCREENSHOT_DIR'];
  if (captureDir) mkdirSync(captureDir, { recursive: true });

  await page.setViewportSize({ width: 1280, height: 820 });
  const mixedRow = await openFleetSidebar(page, baseURL!, 'dark');

  const toggle = mixedRow.locator('[data-web-shell-session-tree-count]');
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveAttribute('data-child-status', 'approval');
  await expect(toggle).toHaveAttribute('data-child-status-multi', 'true');
  await expect(
    toggle.locator('[data-child-status-segment="running"]'),
  ).toBeVisible();
  await expect(
    toggle.locator('[data-child-status-segment="running"]'),
  ).toHaveText('5');
  await expect(
    toggle.locator('[data-child-status-segment="approval"]'),
  ).toBeVisible();
  await expect(
    toggle.locator('[data-child-status-segment="approval"]'),
  ).toHaveText('2');
  await expect(
    toggle.locator('[data-child-status-segment="error"]'),
  ).toBeVisible();
  await expect(
    toggle.locator('[data-child-status-segment="error"]'),
  ).toHaveText('1');
  await expect(toggle.locator('[data-child-total="62"]')).toHaveText('62');

  const darkContrasts = await measureSegmentContrasts(toggle);
  for (const contrast of Object.values(darkContrasts)) {
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  }

  const collapsedHeight = (await mixedRow.boundingBox())!.height;

  // Running parent with all-idle children gets a framed neutral pill separated
  // from the parent's own running ring; quiet parent keeps transparent border.
  const runningIdleRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: '运行中父会话（全空闲子任务）' })
    .first();
  const runningIdleToggle = runningIdleRow.locator(
    '[data-web-shell-session-tree-count]',
  );
  const runningIdleStyle = await runningIdleToggle.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      borderColor: cs.borderTopColor,
      backgroundColor: cs.backgroundColor,
    };
  });
  expect(runningIdleStyle.borderColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(runningIdleStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');

  const quietIdleRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: '空闲父会话（全空闲子任务）' })
    .first();
  const quietIdleToggle = quietIdleRow.locator(
    '[data-web-shell-session-tree-count]',
  );
  const quietIdleStyle = await quietIdleToggle.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      borderColor: cs.borderTopColor,
      backgroundColor: cs.backgroundColor,
    };
  });
  expect(quietIdleStyle.borderColor).toBe('rgba(0, 0, 0, 0)');
  expect(quietIdleStyle.backgroundColor).toBe('rgba(0, 0, 0, 0)');

  // Single-status running-only parent renders running count + divider + total without multi attribute.
  const runningOnlyRow = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: '纯运行批次父会话' })
    .first();
  const runningOnlyToggle = runningOnlyRow.locator(
    '[data-web-shell-session-tree-count]',
  );
  await expect(runningOnlyToggle).toHaveAttribute(
    'data-child-status',
    'running',
  );
  await expect(runningOnlyToggle).not.toHaveAttribute(
    'data-child-status-multi',
  );
  await expect(
    runningOnlyToggle.locator('[data-child-status-segment="running"]'),
  ).toHaveText('4');
  await expect(runningOnlyToggle.locator('[data-child-total="10"]')).toHaveText(
    '10',
  );

  // S1: Expanding keeps the multi-status pill intact and does not grow row height.
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveAttribute('data-child-status', 'approval');
  await expect(toggle).toHaveAttribute('data-child-status-multi', 'true');
  await expect(
    page.locator('[data-web-shell-child-preview]').first(),
  ).toBeVisible();
  const expandedHeight = (await mixedRow.boundingBox())!.height;
  expect(Math.abs(expandedHeight - collapsedHeight)).toBeLessThanOrEqual(1);

  // S3: Leaving and re-hovering the parent toggle opens SessionDetailsTooltip
  // with the complete per-status breakdown.
  await page.mouse.move(900, 600);
  await toggle.hover();
  const dialog = page.locator('[data-web-shell-session-details-content]');
  await expect(dialog).toBeVisible();
  const breakdown = dialog.locator(
    '[data-web-shell-session-details-child-statuses]',
  );
  await expect(breakdown).toBeVisible();
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="running"]'),
  ).toContainText('5');
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="approval"]'),
  ).toContainText('1');
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="input"]'),
  ).toContainText('1');
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="error"]'),
  ).toContainText('1');
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="idle"]'),
  ).toContainText('54');
  await expect(
    breakdown.locator('[data-web-shell-child-status-row="unread"]'),
  ).toHaveCount(0);

  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'dark-expanded-hover.png'),
      clip: { x: 0, y: 0, width: 820, height: 680 },
    });
  }

  // Move pointer away to close popover before narrow width check.
  await page.mouse.move(900, 600);
  await expect(dialog).toBeHidden();

  // S2: Narrow sidebar width (340px -> ~250px row width) collapses rank-3
  // (running) while keeping approval + error + total without overflow.
  const aside = page.locator('aside').first();
  await aside.evaluate((el) => {
    el.style.setProperty('--web-shell-sidebar-width', '340px');
  });
  await expect(
    toggle.locator('[data-child-status-segment="running"]'),
  ).toBeHidden();
  await expect(
    toggle.locator('[data-child-status-segment="approval"]'),
  ).toBeVisible();
  await expect(
    toggle.locator('[data-child-status-segment="error"]'),
  ).toBeVisible();
  await expect(toggle.locator('[data-child-total="62"]')).toBeVisible();
  const narrowMetrics = await mixedRow.evaluate((row) => {
    const title = row.querySelector<HTMLElement>(
      '[data-web-shell-session-title]',
    );
    const pill = row.querySelector<HTMLElement>(
      '[data-web-shell-session-tree-count]',
    );
    const rowRect = row.getBoundingClientRect();
    const titleRect = title!.getBoundingClientRect();
    const pillRect = pill!.getBoundingClientRect();
    return {
      pillRightOverflow: pillRect.right - rowRect.right,
      titlePillGap: pillRect.left - titleRect.right,
      titleWidth: titleRect.width,
      height: rowRect.height,
    };
  });
  expect(narrowMetrics.pillRightOverflow).toBeLessThanOrEqual(1);
  expect(narrowMetrics.titlePillGap).toBeGreaterThanOrEqual(0);
  expect(narrowMetrics.titleWidth).toBeGreaterThan(24);
  expect(Math.abs(narrowMetrics.height - collapsedHeight)).toBeLessThanOrEqual(
    1,
  );

  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'dark-narrow-340.png'),
      clip: { x: 0, y: 0, width: 380, height: 500 },
    });
  }

  // Tighter sidebar width (290px -> <=215px row width) collapses rank-2 (error)
  // too, keeping rank-1 (approval) + total without clipping.
  await aside.evaluate((el) => {
    el.style.setProperty('--web-shell-sidebar-width', '290px');
  });
  await expect(
    toggle.locator('[data-child-status-segment="error"]'),
  ).toBeHidden();
  await expect(
    toggle.locator('[data-child-status-segment="approval"]'),
  ).toBeVisible();
  await expect(toggle.locator('[data-child-total="62"]')).toBeVisible();
  const tightPillOverflow = await mixedRow.evaluate((row) => {
    const pill = row.querySelector<HTMLElement>(
      '[data-web-shell-session-tree-count]',
    )!;
    return (
      pill.getBoundingClientRect().right - row.getBoundingClientRect().right
    );
  });
  expect(tightPillOverflow).toBeLessThanOrEqual(1);

  // Light theme: verify multi-status pill stays WCAG 2.1 AA (>= 4.5:1) and hover details render cleanly.
  const lightRow = await openFleetSidebar(page, baseURL!, 'light', [
    'parent-mixed',
  ]);
  const lightToggle = lightRow.locator('[data-web-shell-session-tree-count]');
  await expect(lightToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(lightToggle).toHaveAttribute('data-child-status-multi', 'true');
  const lightContrasts = await measureSegmentContrasts(lightToggle);
  for (const contrast of Object.values(lightContrasts)) {
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  }
  await page.mouse.move(900, 600);
  await lightToggle.hover();
  await expect(
    page.locator('[data-web-shell-session-details-content]'),
  ).toBeVisible();

  if (captureDir) {
    await page.screenshot({
      path: join(captureDir, 'light-expanded-hover.png'),
      clip: { x: 0, y: 0, width: 820, height: 680 },
    });
  }
});
