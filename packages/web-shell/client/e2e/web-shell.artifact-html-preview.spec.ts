/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  sessionUpdateEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

async function embeddedViewport(workbench: Locator) {
  const handle = await workbench.locator('iframe').elementHandle();
  const contentFrame = await handle?.contentFrame();
  return contentFrame
    ? contentFrame.evaluate(() => ({
        width: document.documentElement.clientWidth,
        height: document.documentElement.clientHeight,
      }))
    : null;
}

async function openHtmlFile(
  page: Page,
  baseURL: string,
  language: 'en' | 'zh-CN' | 'ar',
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

for (const touch of [false, true]) {
  test.describe(touch ? 'touch attachment' : 'desktop attachment', () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: touch ? 360 : 1280, height: 844 },
    });

    test('keeps HTML attachment controls reachable @smoke', async ({
      page,
      baseURL,
    }) => {
      const html = '<h1>Attachment</h1>';
      const attachment = {
        type: 'resource',
        attachmentId: 'incoming.html',
        mimeType: 'text/html',
        size: html.length,
      };
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Open this file', { id: 1 }),
          sessionUpdateEvent(
            { sessionUpdate: 'user_message_chunk', content: attachment },
            2,
          ),
          assistantTextEvent('Ready.', { id: 3 }),
          turnCompleteEvent('incoming', { id: 4 }),
        ],
      });
      await installMockDaemon(page, scenario, { baseURL: String(baseURL) });
      await page.route('**/session/*/attachments/incoming.html', (route) =>
        route.fulfill({ contentType: attachment.mimeType, body: html }),
      );
      await page.goto(`/session/${scenario.sessionId}?lang=en`);
      await page
        .locator('[data-web-shell-user-files]')
        .getByRole('button', { name: /incoming\.html/ })
        .click();
      await page.getByRole('button', { name: 'Preview', exact: true }).click();

      const workbench = page.getByTestId('html-preview-workbench');
      const frame = workbench.locator('iframe');
      await expect(frame).toBeVisible();
      const container = workbench.getByTestId('html-preview-frame');
      await expect(container).toHaveCSS('outline-width', '1px');
      await expect(container).toHaveCSS('outline-offset', '-1px');
      const custom = workbench.getByRole('button', { name: 'Custom' });
      if (touch) await custom.tap();
      else await custom.click();
      await expect(workbench.getByRole('textbox')).toHaveCount(2);
      const original = (await frame.elementHandle())!;
      await workbench.getByRole('button', { name: 'Refresh' }).click();
      await expect(frame).toBeVisible();
      expect(await original.evaluate((el) => el.isConnected)).toBe(false);
      await expect(custom).toHaveAttribute('aria-pressed', 'true');
      await page.getByRole('button', { name: 'Source', exact: true }).click();
      await expect(frame).toHaveCount(0);
      await expect(
        page.locator('.cm-content').filter({ hasText: html }),
      ).toBeVisible();
    });
  });
}

test.describe('HTML artifact preview workbench', () => {
  test('keeps controls inside the narrowest desktop file split @smoke', async ({
    page,
    baseURL,
  }) => {
    await openHtmlFile(page, String(baseURL), 'en', {
      width: 1024,
      height: 768,
    });
    const workbench = page.getByTestId('html-preview-workbench');
    await workbench.getByRole('button', { name: 'Custom' }).click();
    const separator = page.getByRole('separator', {
      name: 'Resize file preview and tree',
    });
    const box = (await separator.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x - 230, box.y + 20, { steps: 8 });
    await page.mouse.up();
    const content = page.getByTestId('workspace-file-content');
    await expect.poll(() => content.evaluate((el) => el.clientWidth)).toBe(120);
    for (const region of [content, workbench]) {
      expect(
        await region.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBe(0);
    }
    await expect(workbench.locator('output')).toBeInViewport({ ratio: 1 });
    await expect(workbench.getByLabel('Width (px)')).toBeInViewport({
      ratio: 1,
    });
    await expect(workbench.getByLabel('Height (px)')).toBeInViewport({
      ratio: 1,
    });
  });

  test('switches device viewports and keeps the frame secure @smoke', async ({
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
    await expect(
      workbench.getByTestId('html-preview-viewport-tablet'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(workbench).toContainText('768 × 1024px');
    await expect
      .poll(() => embeddedViewport(workbench))
      .toEqual({
        width: 768,
        height: 1024,
      });
    const scaled = workbench.getByTestId('html-preview-scaled');
    const frameContainer = workbench.getByTestId('html-preview-frame');
    expect(
      await scaled.evaluate(
        (element) => getComputedStyle(element).borderTopWidth,
      ),
    ).toBe('0px');
    await expect(frameContainer).toHaveCSS('border-top-width', '0px');
    const stage = workbench.getByTestId('html-workbench-stage');
    expect(await stage.getAttribute('role')).toBe('region');
    expect(await stage.getAttribute('tabindex')).toBe('0');
    await stage.focus();
    expect(
      await stage.evaluate((element) => document.activeElement === element),
    ).toBe(true);
    const frame = workbench.locator('iframe');
    await expect(frame).toHaveCSS('border-top-width', '0px');
    await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
    await expect(frame).not.toHaveAttribute('allow');
    await expect(workbench.getByTestId('html-preview-refresh')).toHaveCount(0);
    await expect(
      workbench.getByTestId('html-preview-source-toggle'),
    ).toHaveCount(0);
    await workbench.getByTestId('html-preview-viewport-custom').click();
    await expect(
      workbench.getByTestId('html-preview-viewport-custom'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(workbench).toContainText('1024 × 768px');
    await expect
      .poll(() => embeddedViewport(workbench))
      .toEqual({
        width: 1024,
        height: 768,
      });
    await workbench.getByTestId('html-preview-viewport-mobile').click();
    await expect(
      workbench.getByTestId('html-preview-viewport-mobile'),
    ).toHaveAttribute('aria-pressed', 'true');
    await expect(workbench).toContainText('390 × 844px');
    await expect
      .poll(() => embeddedViewport(workbench))
      .toEqual({
        width: 390,
        height: 844,
      });
  });

  test('keeps the custom workbench usable at 320px @smoke', async ({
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

  test('wraps controls and avoids panel overflow on a narrow screen in zh-CN @smoke', async ({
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
    await expect
      .poll(() => embeddedViewport(workbench))
      .toEqual({
        width: 1440,
        height: 900,
      });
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

  test('fills a wide panel with the desktop preview @smoke', async ({
    page,
    baseURL,
  }) => {
    await openHtmlFile(page, String(baseURL), 'en', {
      width: 2000,
      height: 900,
    });
    const workbench = page.getByTestId('html-preview-workbench');
    const fullscreen = page.getByRole('button', { name: 'Fullscreen' });
    await expect(fullscreen).toBeVisible();
    await fullscreen.click();
    const stage = workbench.getByTestId('html-workbench-stage');
    const frame = workbench.getByTestId('html-preview-frame');
    await expect
      .poll(async () =>
        stage.evaluate((element) => {
          const style = getComputedStyle(element);
          return (
            element.clientWidth -
            parseFloat(style.paddingLeft) -
            parseFloat(style.paddingRight)
          );
        }),
      )
      .toBeGreaterThan(1200);
    const contentWidth = await stage.evaluate((element) => {
      const style = getComputedStyle(element);
      return (
        element.clientWidth -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight)
      );
    });
    const frameBox = await frame.boundingBox();
    expect(frameBox).not.toBeNull();
    expect(frameBox!.width).toBeCloseTo(contentWidth, 0);
  });

  test('keeps a scaled frame aligned in RTL @smoke', async ({
    page,
    baseURL,
  }) => {
    await openHtmlFile(page, String(baseURL), 'ar');
    const workbench = page.getByTestId('html-preview-workbench');
    await workbench.getByTestId('html-preview-viewport-tablet').click();
    const scale = workbench.locator('input[type="range"]');
    await scale.evaluate((element) => {
      const input = element as HTMLInputElement;
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, '50');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await expect(workbench.locator('output')).toHaveText('50%');
    const frameBox = await workbench
      .getByTestId('html-preview-frame')
      .boundingBox();
    const scaledBox = await workbench
      .getByTestId('html-preview-scaled')
      .boundingBox();
    expect(frameBox).not.toBeNull();
    expect(scaledBox).not.toBeNull();
    expect(scaledBox!.x).toBeCloseTo(frameBox!.x, 0);
    expect(scaledBox!.width).toBeCloseTo(frameBox!.width, 0);
    await expect
      .poll(async () => {
        const handle = await workbench.locator('iframe').elementHandle();
        const contentFrame = await handle?.contentFrame();
        return contentFrame
          ? contentFrame.evaluate(() => document.documentElement.clientWidth)
          : null;
      })
      .toBe(768);
  });
});
