/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6ZQAAAABJRU5ErkJggg==',
  'base64',
);

const SCREENSHOT_TABLE_MARKDOWN = [
  '### 实际效果截图',
  '',
  '| 场景 | 桌面端 | 手机端 |',
  '|---|---|---|',
  '| 正常浏览 | [查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-history.png) | [查看截图](.qwen/e2e-tests/s1-preview-35849/mobile-history.png) |',
  '| 失败重试 | [查看截图](.qwen/e2e-tests/s1-preview-35849/desktop-failure.png) | [查看截图](.qwen/e2e-tests/s1-preview-35849/mobile-failure.png) |',
  '',
  '[手机侧栏截图](.qwen/e2e-tests/s1-preview-35849/mobile-sidebar.png)',
  '',
  '[Folder](shots) [Error](error.png) [Fallback](root.png)',
].join('\n');

test('@smoke opens relative screenshot links inside Markdown tables and prose for a worktree session', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1500, height: 1000 });
  const workspaceCwd = '/workspace/demo';
  const worktreePath = `${workspaceCwd}/.qwen/worktrees/eager-leaf-620e74`;
  const desktopWorktreeRel =
    '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/desktop-history.png';
  const sidebarWorktreeRel =
    '.qwen/worktrees/eager-leaf-620e74/.qwen/e2e-tests/s1-preview-35849/mobile-sidebar.png';
  const availableFiles = new Set([
    desktopWorktreeRel,
    sidebarWorktreeRel,
    'root.png',
    'error.png',
  ]);

  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      features: [
        ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
        'session_branch_worktree',
      ],
    },
    sessions: [],
    sessionId: 'sess-worktree-screenshots',
    events: [
      userTextEvent('展示截图', { id: 1 }),
      assistantTextEvent(SCREENSHOT_TABLE_MARKDOWN, { id: 2 }),
      turnCompleteEvent('turn-1', { id: 3 }),
    ],
  });

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });

  const statPaths: string[] = [];
  const byteReadPaths: string[] = [];
  const status = Promise.withResolvers<void>();
  await page.route(`**/session/${scenario.sessionId}/status`, async (route) => {
    await status.promise;
    await route.fulfill({
      json: {
        sessionId: scenario.sessionId,
        workspaceCwd,
        worktree: {
          slug: 'eager-leaf-620e74',
          path: worktreePath,
          branch: 'HEAD',
        },
      },
    });
  });

  await page.route('**/stat?*', (route) => {
    const filePath = new URL(route.request().url()).searchParams.get('path');
    if (filePath) statPaths.push(filePath);
    if (filePath?.endsWith('/shots'))
      return route.fulfill({ json: { type: 'directory' } });
    if (filePath?.endsWith('/error.png'))
      return route.fulfill({
        status: 500,
        json: {
          errorKind: 'internal_error',
          error: 'Stat service unavailable',
        },
      });
    if (filePath && availableFiles.has(filePath)) {
      return route.fulfill({
        json: { type: 'file', sizeBytes: PNG_1PX.length, modifiedMs: 1 },
      });
    }
    return route.fulfill({
      status: 404,
      json: { errorKind: 'path_not_found', error: 'ENOENT' },
    });
  });

  await page.route('**/file/bytes?*', (route) => {
    const params = new URL(route.request().url()).searchParams;
    const filePath = params.get('path') ?? '';
    byteReadPaths.push(filePath);
    if (!availableFiles.has(filePath)) {
      return route.fulfill({ status: 404, json: { error: 'ENOENT' } });
    }
    const offset = Number(params.get('offset') ?? 0);
    const chunk = PNG_1PX.subarray(
      offset,
      offset + Number(params.get('maxBytes') ?? PNG_1PX.length),
    );
    return route.fulfill({
      json: {
        path: filePath,
        offset,
        sizeBytes: PNG_1PX.length,
        returnedBytes: chunk.length,
        contentBase64: chunk.toString('base64'),
      },
    });
  });

  await page.goto(`/session/${scenario.sessionId}?lang=zh-CN`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  const pendingLink = page.locator('table a').first();
  await expect(pendingLink).toBeVisible();
  await expect(pendingLink).not.toHaveAttribute('role', 'button');
  await pendingLink.click();
  expect(statPaths).toEqual([]);
  status.resolve();
  const tableScreenshotLink = page
    .locator(
      'table a[role="button"][title=".qwen/e2e-tests/s1-preview-35849/desktop-history.png"]',
    )
    .first();
  await expect(tableScreenshotLink).toBeVisible();
  await tableScreenshotLink.click();

  const previewImg = page.locator('img[class*="imagePreview"]').first();
  await expect(previewImg).toBeVisible();
  await expect
    .poll(() =>
      previewImg.evaluate((el) => {
        const img = el as HTMLImageElement;
        return (
          img.src.startsWith('blob:') &&
          img.alt === 'desktop-history.png' &&
          img.complete &&
          img.naturalWidth === 1 &&
          img.naturalHeight === 1
        );
      }),
    )
    .toBe(true);
  expect(statPaths).toContain(desktopWorktreeRel);
  expect(byteReadPaths).toContain(desktopWorktreeRel);

  const standaloneLink = page.getByRole('button', { name: '手机侧栏截图' });
  await expect(standaloneLink).toBeVisible();
  await standaloneLink.press('Space');

  await expect
    .poll(() => byteReadPaths.includes(sidebarWorktreeRel))
    .toBe(true);
  await expect
    .poll(() =>
      previewImg.evaluate((el) => {
        const img = el as HTMLImageElement;
        return (
          img.src.startsWith('blob:') &&
          img.alt === 'mobile-sidebar.png' &&
          img.complete &&
          img.naturalWidth === 1 &&
          img.naturalHeight === 1
        );
      }),
    )
    .toBe(true);

  const toasts = page.locator('[data-web-shell-toast-host]');
  await page.getByRole('button', { name: 'Folder', exact: true }).click();
  await expect(toasts).toContainText('预览文件失败');
  await page.getByRole('button', { name: 'Error', exact: true }).click();
  await expect(toasts).toContainText('Stat service unavailable');
  expect(statPaths).not.toContain('error.png');
  expect(statPaths).not.toContain('shots');
  expect(byteReadPaths).not.toContain('error.png');
  await page
    .getByRole('button', { name: 'Fallback', exact: true })
    .press('Enter');
  await expect(previewImg).toHaveAttribute('alt', 'root.png');
  expect(statPaths).toContain('.qwen/worktrees/eager-leaf-620e74/root.png');
  expect(byteReadPaths).toContain('root.png');
});

test('@smoke a late workspace file response cannot replace the latest Markdown preview', async ({
  page,
}, info) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show results', { id: 1 }),
      assistantTextEvent('[First](a.png) [Second](b.png)', { id: 2 }),
      turnCompleteEvent('turn-1', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const reads: string[] = [];
  await page.route('**/stat?*', async (route) => {
    if (new URL(route.request().url()).searchParams.get('path') === 'a.png') {
      held.resolve();
      await release.promise;
    }
    await route.fulfill({
      json: { type: 'file', sizeBytes: PNG_1PX.length, modifiedMs: 1 },
    });
  });
  await page.route('**/file/bytes?*', (route) => {
    const path = new URL(route.request().url()).searchParams.get('path')!;
    reads.push(path);
    return route.fulfill({
      json: {
        path,
        offset: 0,
        sizeBytes: PNG_1PX.length,
        returnedBytes: PNG_1PX.length,
        contentBase64: PNG_1PX.toString('base64'),
      },
    });
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  await page.getByRole('button', { name: 'First', exact: true }).click();
  await held.promise;
  await page.getByRole('button', { name: 'Second', exact: true }).click();
  const preview = page.locator('img[class*="imagePreview"]').first();
  await expect(preview).toHaveAttribute('alt', 'b.png');
  const response = page.waitForResponse((url) =>
    url.url().includes('stat?path=a.png'),
  );
  release.resolve();
  await (await response).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(preview).toHaveAttribute('alt', 'b.png');
  expect(reads).toEqual(['b.png']);
});
