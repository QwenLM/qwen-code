/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

async function openHtmlFile(
  page: Page,
  baseURL: string,
  language: 'en' | 'zh-CN',
  viewport = { width: 960, height: 900 },
) {
  const workspaceCwd = '/tmp/qwen-html-preview-workbench-e2e';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      workspaceCwd,
      workspaces: [
        {
          id: 'html-preview-workspace',
          cwd: workspaceCwd,
          primary: true,
          trusted: true,
        },
      ],
    },
    events: [
      userTextEvent('Open the HTML artifact.', { id: 1 }),
      assistantTextEvent('HTML artifact ready.', { id: 2 }),
      turnCompleteEvent('html-preview-ready', { id: 3 }),
    ],
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path') ?? '';
    if (/^(?:\/workspaces\/[^/]+)?\/list$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          kind: 'list',
          path,
          entries:
            path === '.'
              ? [{ name: 'index.html', kind: 'file', ignored: false }]
              : [],
          truncated: false,
        },
      });
      return;
    }
    if (/^(?:\/workspaces\/[^/]+)?\/stat$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          kind: 'stat',
          path,
          type: 'file',
          sizeBytes: 180,
          modifiedMs: 1,
        },
      });
      return;
    }
    if (/^(?:\/workspaces\/[^/]+)?\/file$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          kind: 'file',
          path,
          content:
            '<!doctype html><html><body><h1>Workbench fixture</h1></body></html>',
          encoding: 'utf-8',
          truncated: false,
          sizeBytes: 180,
        },
      });
      return;
    }
    await route.fallback();
  });
  await page.setViewportSize(viewport);
  await page.goto(`/session/${scenario.sessionId}?lang=${language}`);
  await expect(
    page.getByText('HTML artifact ready.', { exact: true }),
  ).toBeVisible();
  await page.getByTestId('chat-header-workspace').click();
  const browser = page.getByTestId('workspace-file-browser');
  await expect(
    browser.getByRole('treeitem', { name: 'index.html', exact: true }),
  ).toBeVisible();
  await browser
    .getByRole('treeitem', { name: 'index.html', exact: true })
    .click();
  await expect(page.getByTestId('html-preview-workbench')).toBeVisible();
}

test.describe('HTML artifact preview workbench', () => {
  test('switches device viewports and keeps the frame secure', async ({
    page,
    baseURL,
  }, testInfo) => {
    const screenshotDir = process.env['WEB_SHELL_E2E_SCREENSHOT_DIR'];
    await openHtmlFile(page, String(baseURL), 'en');
    const workbench = page.getByTestId('html-preview-workbench');
    await expect(
      workbench.getByRole('group', { name: 'Preview viewport' }),
    ).toBeVisible();
    await expect(
      workbench.getByTestId('html-preview-viewport-desktop'),
    ).toHaveAttribute('aria-pressed', 'true');
    await page.screenshot({
      path:
        screenshotDir === undefined
          ? testInfo.outputPath('html-preview-desktop.png')
          : `${screenshotDir}/html-preview-desktop.png`,
      fullPage: true,
    });
    await workbench.getByTestId('html-preview-viewport-tablet').click();
    await expect(workbench).toContainText('Tablet');
    await expect(workbench).toContainText('768 × 1024px');
    const frame = workbench.locator('iframe');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(frame).not.toHaveAttribute('allow');
    await expect(workbench.getByTestId('html-preview-refresh')).toHaveCount(0);
    await expect(
      workbench.getByTestId('html-preview-source-toggle'),
    ).toHaveCount(0);
    await workbench.getByTestId('html-preview-viewport-mobile').click();
    await expect(workbench).toContainText('Mobile');
  });

  test('keeps the custom workbench usable at 320px', async ({
    page,
    baseURL,
  }) => {
    await openHtmlFile(page, String(baseURL), 'en', {
      width: 320,
      height: 844,
    });
    const workbench = page.getByTestId('html-preview-workbench');
    await workbench.getByTestId('html-preview-viewport-custom').click();
    await expect(workbench.getByLabel('Width (px)')).toBeVisible();
    await expect(workbench.getByLabel('Height (px)')).toBeVisible();
    await expect(workbench.getByLabel('Scale')).toBeVisible();
    const stage = workbench.getByTestId('html-workbench-stage');
    const stageBox = await stage.boundingBox();
    const frameBox = await workbench
      .getByTestId('html-preview-frame')
      .boundingBox();
    expect(stageBox).not.toBeNull();
    expect(frameBox).not.toBeNull();
    expect(frameBox!.x).toBeGreaterThanOrEqual(stageBox!.x - 1);
    expect(
      await stage.evaluate((element) => element.scrollWidth),
    ).toBeGreaterThanOrEqual(1024);
    expect(
      await workbench.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(0);
  });

  test('wraps controls and avoids panel overflow on a narrow screen in zh-CN', async ({
    page,
    baseURL,
  }, testInfo) => {
    const screenshotDir = process.env['WEB_SHELL_E2E_SCREENSHOT_DIR'];
    await openHtmlFile(page, String(baseURL), 'zh-CN', {
      width: 390,
      height: 844,
    });
    const workbench = page.getByTestId('html-preview-workbench');
    await expect(
      workbench.getByRole('group', { name: '预览视口' }),
    ).toBeVisible();
    await expect(workbench.getByTestId('html-preview-refresh')).toHaveCount(0);
    await expect(page.getByRole('button', { name: '刷新' })).toBeVisible();
    await workbench.getByTestId('html-preview-viewport-custom').click();
    const width = workbench.getByLabel('宽度（px）');
    const height = workbench.getByLabel('高度（px）');
    await width.fill('1440');
    await height.fill('900');
    await width.press('Enter');
    await height.press('Enter');
    await expect(workbench).toContainText('1440 × 900px');
    const frame = workbench.getByTestId('html-preview-frame');
    const stage = workbench.getByTestId('html-workbench-stage');
    const customBox = await frame.boundingBox();
    const stageBox = await stage.boundingBox();
    expect(customBox?.width).toBeCloseTo(1440, 0);
    expect(stageBox).not.toBeNull();
    expect(customBox!.x).toBeGreaterThanOrEqual(stageBox!.x - 1);
    const scrollMetrics = await stage.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
      return {
        scrollLeft: element.scrollLeft,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      };
    });
    expect(scrollMetrics.scrollWidth).toBeGreaterThan(
      scrollMetrics.clientWidth,
    );
    expect(
      scrollMetrics.scrollLeft + scrollMetrics.clientWidth,
    ).toBeGreaterThanOrEqual(1440);
    const scrolledBox = await frame.boundingBox();
    expect(scrolledBox!.x + scrolledBox!.width).toBeLessThanOrEqual(
      stageBox!.x + stageBox!.width + 1,
    );
    expect(
      await workbench.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    const outerSource = page.getByRole('button', { name: '源码' });
    await expect(outerSource).toBeVisible();
    await outerSource.click();
    await expect(page.getByTestId('html-preview-workbench')).toHaveCount(0);
    await expect(page.locator('.cm-content')).toBeVisible();
    await page.getByRole('button', { name: '预览', exact: true }).click();
    const restoredWorkbench = page.getByTestId('html-preview-workbench');
    await expect(restoredWorkbench).toBeVisible();
    await expect(restoredWorkbench.locator('iframe')).toHaveCount(1);
    expect(
      await restoredWorkbench.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    );
    expect(overflow).toBe(0);
    await page.screenshot({
      path:
        screenshotDir === undefined
          ? testInfo.outputPath('html-preview-mobile.png')
          : `${screenshotDir}/html-preview-mobile.png`,
      fullPage: true,
    });
  });
});
