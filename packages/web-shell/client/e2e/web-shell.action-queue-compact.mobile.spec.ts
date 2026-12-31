/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

test.use({ viewport: { width: 390, height: 844 } });
test.setTimeout(120_000);

const workspaceCwd = '/tmp/qwen-code-worktree';
const observedAt = '2026-12-30T10:00:00Z';

function pr(number: number) {
  return {
    number,
    url: `https://github.com/qwenlm/qwen-code/pull/${number}`,
    state: 'open' as const,
    activity: {
      observedAt,
      headSha: 'a'.repeat(40),
      checks: 'failing' as const,
      failingChecks: ['Linux build'],
    },
  };
}

test('keeps distinguishing PR numbers and long touch titles readable in narrow rows @smoke', async ({
  page,
}, testInfo) => {
  const sessions: DaemonSessionSummary[] = [
    {
      sessionId: 'fix-tests-a',
      displayName: 'Fix tests',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      updatedAt: observedAt,
      prs: [pr(23236)],
    },
    {
      sessionId: 'fix-tests-b',
      displayName: 'Fix tests',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      updatedAt: observedAt,
      prs: [pr(23237)],
    },
    {
      sessionId: 'long-title',
      displayName:
        'Long approval session title for checking narrow touch wrapping',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: true,
      isWaitingForPermission: true,
      isWaitingForUserQuestion: true,
      updatedAt: observedAt,
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'fix-tests-a',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'worktree', cwd: workspaceCwd, primary: true, trusted: true },
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto('/?lang=zh-CN');
  await page.getByRole('button', { name: '切换菜单' }).tap();
  await page
    .getByRole('button', { name: /待我处理/ })
    .first()
    .tap();

  const rows = page.locator('li button').filter({ hasText: 'Fix tests' });
  const longRow = page
    .locator('li button')
    .filter({ hasText: 'Long approval session title' });
  await expect(rows).toHaveCount(2);
  await expect(longRow).toHaveCount(1);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    const layout = await rows.evaluateAll((nodes) =>
      nodes.map((node) => {
        const button = node as HTMLElement;
        const detail = button.children[2] as HTMLElement;
        const buttonRect = button.getBoundingClientRect();
        const detailRect = detail.getBoundingClientRect();
        const prIds = Array.from(detail.querySelectorAll('bdi'))
          .slice(1)
          .map((node) => {
            const rect = node.getBoundingClientRect();
            return {
              text: node.textContent,
              left: rect.left,
              right: rect.right,
              top: rect.top,
              bottom: rect.bottom,
            };
          });
        return {
          text: button.innerText,
          height: buttonRect.height,
          top: buttonRect.top,
          bottom: buttonRect.bottom,
          left: buttonRect.left,
          right: buttonRect.right,
          rowOverflow: button.scrollWidth - button.clientWidth,
          detailOverflow: detail.scrollWidth - detail.clientWidth,
          detailRight: detailRect.right,
          detailLeft: detailRect.left,
          prIds,
        };
      }),
    );
    expect(layout.every((row) => row.prIds.length === 1)).toBe(true);
    expect(
      new Set(layout.flatMap((row) => row.prIds.map((id) => id.text))),
    ).toEqual(new Set(['qwenlm/qwen-code#23236', 'qwenlm/qwen-code#23237']));
    expect(
      layout.filter((row) => row.text.includes('qwenlm/qwen-code#23236')),
    ).toHaveLength(1);
    expect(
      layout.filter((row) => row.text.includes('qwenlm/qwen-code#23237')),
    ).toHaveLength(1);
    for (const row of layout) {
      expect(row.height).toBeGreaterThanOrEqual(44);
      expect(row.right).toBeLessThanOrEqual(width + 1);
      expect(row.rowOverflow).toBeLessThanOrEqual(0);
      expect(row.detailOverflow).toBeLessThanOrEqual(0);
      expect(row.detailRight).toBeLessThanOrEqual(row.right + 1);
      expect(row.detailLeft).toBeGreaterThanOrEqual(row.left - 1);
      for (const id of row.prIds) {
        expect(id.right).toBeLessThanOrEqual(row.right + 1);
        expect(id.left).toBeGreaterThanOrEqual(row.left - 1);
        expect(id.top).toBeGreaterThanOrEqual(row.top - 1);
        expect(id.bottom).toBeLessThanOrEqual(row.bottom + 1);
      }
    }
    expect(layout[0].bottom).toBeLessThanOrEqual(layout[1].top);

    const wrappedTitle = await longRow.evaluate((node) => {
      const button = node as HTMLElement;
      const title = button.children[0] as HTMLElement;
      const titleRect = title.getBoundingClientRect();
      const reason = button.children[1] as HTMLElement;
      const reasonRect = reason.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      return {
        overflow: title.scrollWidth - title.clientWidth,
        rowOverflow: button.scrollWidth - button.clientWidth,
        left: titleRect.left,
        right: titleRect.right,
        top: titleRect.top,
        bottom: titleRect.bottom,
        buttonLeft: buttonRect.left,
        buttonRight: buttonRect.right,
        buttonTop: buttonRect.top,
        buttonBottom: buttonRect.bottom,
        visible: getComputedStyle(title).whiteSpace,
        fontSize: getComputedStyle(title).fontSize,
        reason: reason.textContent,
        reasonOverflow: reason.scrollWidth - reason.clientWidth,
        reasonLeft: reasonRect.left,
        reasonRight: reasonRect.right,
        reasonTop: reasonRect.top,
        reasonBottom: reasonRect.bottom,
      };
    });
    expect(wrappedTitle.overflow).toBeLessThanOrEqual(0);
    expect(wrappedTitle.rowOverflow).toBeLessThanOrEqual(0);
    expect(wrappedTitle.visible).toBe('normal');
    expect(wrappedTitle.left).toBeGreaterThanOrEqual(
      wrappedTitle.buttonLeft - 1,
    );
    expect(wrappedTitle.right).toBeLessThanOrEqual(
      wrappedTitle.buttonRight + 1,
    );
    expect(wrappedTitle.top).toBeGreaterThanOrEqual(wrappedTitle.buttonTop - 1);
    expect(wrappedTitle.bottom).toBeLessThanOrEqual(
      wrappedTitle.buttonBottom + 1,
    );
    expect(wrappedTitle.reason).toBe('待批准 · 需输入');
    expect(wrappedTitle.reasonOverflow).toBeLessThanOrEqual(0);
    expect(wrappedTitle.reasonLeft).toBeGreaterThanOrEqual(
      wrappedTitle.buttonLeft - 1,
    );
    expect(wrappedTitle.reasonRight).toBeLessThanOrEqual(
      wrappedTitle.buttonRight + 1,
    );
    expect(wrappedTitle.reasonTop).toBeGreaterThanOrEqual(
      wrappedTitle.buttonTop - 1,
    );
    expect(wrappedTitle.reasonBottom).toBeLessThanOrEqual(
      wrappedTitle.buttonBottom + 1,
    );
  }

  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() =>
    localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge'),
  );
  await page.goto('/?lang=zh-CN', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '切换菜单' }).tap();
  await page
    .getByRole('button', { name: /待我处理/ })
    .first()
    .tap();
  await expect(rows).toHaveCount(2);
  await expect(longRow).toHaveCount(1);

  const scaled = await rows.evaluateAll((nodes) =>
    nodes.map((node) => {
      const button = node as HTMLElement;
      const detail = button.children[2] as HTMLElement;
      const buttonRect = button.getBoundingClientRect();
      return {
        height: buttonRect.height,
        right: buttonRect.right,
        rowOverflow: button.scrollWidth - button.clientWidth,
        detailOverflow: detail.scrollWidth - detail.clientWidth,
        prIds: Array.from(detail.querySelectorAll('bdi'))
          .slice(1)
          .map((id) => id.textContent),
      };
    }),
  );
  expect(scaled.every((row) => row.prIds.length === 1)).toBe(true);
  expect(new Set(scaled.flatMap((row) => row.prIds))).toEqual(
    new Set(['qwenlm/qwen-code#23236', 'qwenlm/qwen-code#23237']),
  );
  for (const row of scaled) {
    expect(row.height).toBeGreaterThanOrEqual(44);
    expect(row.right).toBeLessThanOrEqual(391);
    expect(row.rowOverflow).toBeLessThanOrEqual(0);
    expect(row.detailOverflow).toBeLessThanOrEqual(0);
  }

  const scaledLong = await longRow.evaluate((node) => {
    const button = node as HTMLElement;
    const title = button.children[0] as HTMLElement;
    const reason = button.children[1] as HTMLElement;
    return {
      fontSize: getComputedStyle(title).fontSize,
      whiteSpace: getComputedStyle(title).whiteSpace,
      titleOverflow: title.scrollWidth - title.clientWidth,
      reasonOverflow: reason.scrollWidth - reason.clientWidth,
      rowOverflow: button.scrollWidth - button.clientWidth,
      reason: reason.textContent,
    };
  });
  expect(scaledLong.fontSize).toBe('21px');
  expect(scaledLong.whiteSpace).toBe('normal');
  expect(scaledLong.titleOverflow).toBeLessThanOrEqual(0);
  expect(scaledLong.reasonOverflow).toBeLessThanOrEqual(0);
  expect(scaledLong.rowOverflow).toBeLessThanOrEqual(0);
  expect(scaledLong.reason).toBe('待批准 · 需输入');
});
