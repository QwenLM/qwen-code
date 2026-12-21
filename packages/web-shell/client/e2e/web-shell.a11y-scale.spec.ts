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
  replayCompleteEvent,
  thoughtTextEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const TABLE_MARKDOWN = [
  '### Readability verification summary',
  '',
  '| Surface | Contrast (Light) | Base Size | 150% Scale | Status |',
  '| --- | --- | --- | --- | --- |',
  '| Muted metadata | 6.77:1 on #ffffff | 12px | 18px | Pass |',
  '| Secondary text | 7.88:1 on #f3f3f5 | 13px | 19.8px | Pass |',
  '| Enhanced table | 19.79:1 on #ffffff | 14px | 21px | Pass |',
].join('\n');

async function submitCommand(page: Page, command: string): Promise<void> {
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.focus();
  await page.keyboard.press(
    process.platform === 'darwin' ? 'Meta+A' : 'Control+A',
  );
  await page.keyboard.insertText(command);
  await page.locator('[data-web-shell-composer-submit]').click();
}

function wcagContrastHex(fgHex: string, bgHex: string): number {
  const parse = (hex: string): [number, number, number] => {
    const clean = hex.trim().replace('#', '');
    const full =
      clean.length === 3
        ? clean
            .split('')
            .map((ch) => ch + ch)
            .join('')
        : clean;
    return [
      parseInt(full.slice(0, 2), 16),
      parseInt(full.slice(2, 4), 16),
      parseInt(full.slice(4, 6), 16),
    ];
  };
  const lum = (rgb: [number, number, number]) => {
    const [r, g, b] = rgb.map((c) => {
      const s = c / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const l1 = lum(parse(fgHex));
  const l2 = lum(parse(bgHex));
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test('scales secondary surfaces cleanly to 150% without clipping or overflow and preserves WCAG AA light contrast @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 840 });

  const scenario = createWebShellDaemonScenario({
    displayName: 'Senior Readability Audit Session',
    events: [
      userTextEvent('Audit theme contrast and 150% font scaling.', { id: 1 }),
      thoughtTextEvent(
        'Checking muted foreground contrast in light mode and anti-clipping across tool cards, tables, context headers, and dialogs.',
        { id: 2 },
      ),
      {
        id: 3,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tool-edit-1',
            toolName: 'edit',
            title: 'packages/web-shell/client/App.module.css',
            kind: 'edit',
            status: 'completed',
            rawInput: {
              file_path: 'packages/web-shell/client/App.module.css',
            },
            content: [
              {
                type: 'diff',
                path: 'packages/web-shell/client/App.module.css',
                oldText:
                  '.themeLight {\n  --muted-foreground: #a3a3a5;\n  --secondary-foreground: #747476;\n}\n',
                newText:
                  '.themeLight {\n  --muted-foreground: #595b63;\n  --secondary-foreground: #484b52;\n}\n',
              },
            ],
          },
        },
      },
      assistantTextEvent(TABLE_MARKDOWN, { id: 4 }),
      turnCompleteEvent('prompt-a11y-scale', { id: 5 }),
    ],
  });

  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=en`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId, { timeout: 45_000 });
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );

  await expect(
    page.getByRole('heading', { name: 'Readability verification summary' }),
  ).toBeVisible();

  // 1. Verify live Light theme tokens reach WCAG 2.1 AA >= 4.5:1 on the rendered shell.
  const lightTokens = await page.evaluate(() => {
    const root = document.querySelector<HTMLElement>('[data-web-shell-root]');
    if (!root) throw new Error('Missing [data-web-shell-root]');
    const style = getComputedStyle(root);
    return {
      bg: style.getPropertyValue('--background').trim(),
      secondary: style.getPropertyValue('--secondary').trim(),
      mutedFg: style.getPropertyValue('--muted-foreground').trim(),
      secondaryFg: style.getPropertyValue('--secondary-foreground').trim(),
      editorDimmed: style.getPropertyValue('--chat-editor-text-dimmed').trim(),
      warning: style.getPropertyValue('--warning-color').trim(),
    };
  });

  expect(
    wcagContrastHex(lightTokens.mutedFg, lightTokens.bg),
  ).toBeGreaterThanOrEqual(6.0);
  expect(
    wcagContrastHex(lightTokens.mutedFg, lightTokens.secondary),
  ).toBeGreaterThanOrEqual(5.4);
  expect(
    wcagContrastHex(lightTokens.secondaryFg, lightTokens.secondary),
  ).toBeGreaterThanOrEqual(6.0);
  expect(
    wcagContrastHex(lightTokens.editorDimmed, lightTokens.bg),
  ).toBeGreaterThanOrEqual(4.5);
  expect(
    wcagContrastHex(lightTokens.warning, lightTokens.secondary),
  ).toBeGreaterThanOrEqual(4.5);

  // Measure baseline (1.0x) computed sizes before activating 150% scaling.
  const copyButton = page
    .locator('[data-selection-copy-table]')
    .getByRole('button', { name: 'Copy', exact: true });
  await expect(copyButton).toBeVisible();

  const beforeSizes = await page.evaluate(() => {
    const table = document.querySelector<HTMLElement>(
      '[data-selection-copy-table] table',
    );
    const headerTitle = Array.from(
      document.querySelectorAll<HTMLElement>(
        'header button, header span, header div',
      ),
    ).find(
      (el) =>
        el.childElementCount === 0 &&
        el.textContent?.trim() === 'Senior Readability Audit Session',
    );
    return {
      tableFont: table ? parseFloat(getComputedStyle(table).fontSize) : 0,
      headerFont: headerTitle
        ? parseFloat(getComputedStyle(headerTitle).fontSize)
        : 0,
    };
  });
  expect(beforeSizes.tableFont).toBeCloseTo(14, 0);
  expect(beforeSizes.headerFont).toBeCloseTo(14, 0);

  // 2. Select the 150% (xxlarge) preference so the shell provider applies the
  // xxlarge token ladder, including the non-linear secondary-text floor.
  await page.evaluate(() => {
    window.localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge');
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'qwen-code-web-shell-font-scale',
        newValue: 'xxlarge',
      }),
    );
  });

  // Wait for both table font and transitioned toolbar button font to settle at 150%.
  await expect
    .poll(async () =>
      page.evaluate(() => {
        const table = document.querySelector<HTMLElement>(
          '[data-selection-copy-table] table',
        );
        const copyBtn = Array.from(
          document.querySelectorAll<HTMLElement>(
            '[data-selection-copy-table] button',
          ),
        ).find((el) => el.textContent?.trim() === 'Copy');
        return {
          tableFont: table
            ? Math.round(parseFloat(getComputedStyle(table).fontSize))
            : 0,
          copyBtnFont: copyBtn
            ? Math.round(parseFloat(getComputedStyle(copyBtn).fontSize) * 10) /
              10
            : 0,
        };
      }),
    )
    .toEqual({ tableFont: 21, copyBtnFont: 19.8 });

  // Measure context header, enhanced table & toolbar metrics before opening the right panel (wide container).
  const mainSurfaceMetrics = await page.evaluate(() => {
    const headerTitle = Array.from(
      document.querySelectorAll<HTMLElement>(
        'header button, header span, header div',
      ),
    ).find(
      (el) =>
        el.childElementCount === 0 &&
        el.textContent?.trim() === 'Senior Readability Audit Session',
    );
    const copyBtn = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[data-selection-copy-table] button',
      ),
    ).find((el) => el.textContent?.trim() === 'Copy');
    const toolbar = copyBtn?.closest<HTMLElement>(
      '[data-selection-copy-ignore]',
    );
    const th = document.querySelector<HTMLElement>(
      '[data-selection-copy-table] th',
    );
    const clippedButtons: string[] = [];
    for (const btn of document.querySelectorAll<HTMLElement>(
      '[data-selection-copy-table] [data-selection-copy-ignore] button',
    )) {
      if (btn.clientHeight > 0 && btn.scrollHeight > btn.clientHeight + 2) {
        clippedButtons.push(
          `${btn.textContent?.trim() || btn.getAttribute('aria-label') || 'button'}(${btn.scrollHeight}>${btn.clientHeight})`,
        );
      }
    }
    return {
      pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      headerFont: headerTitle
        ? parseFloat(getComputedStyle(headerTitle).fontSize)
        : 0,
      headerClipped: headerTitle
        ? headerTitle.scrollHeight > headerTitle.clientHeight + 2
        : false,
      toolbarFont: toolbar ? parseFloat(getComputedStyle(toolbar).fontSize) : 0,
      copyBtnFont: copyBtn ? parseFloat(getComputedStyle(copyBtn).fontSize) : 0,
      toolbarHeight: toolbar ? toolbar.getBoundingClientRect().height : 0,
      thHeight: th ? th.getBoundingClientRect().height : 0,
      clippedButtons,
    };
  });

  expect(mainSurfaceMetrics.pageOverflowX).toBeLessThanOrEqual(1);
  expect(mainSurfaceMetrics.headerFont).toBeCloseTo(21, 0);
  expect(mainSurfaceMetrics.headerClipped).toBe(false);
  expect(mainSurfaceMetrics.toolbarFont).toBeGreaterThanOrEqual(19);
  expect(mainSurfaceMetrics.copyBtnFont).toBeGreaterThanOrEqual(18);
  expect(mainSurfaceMetrics.toolbarHeight).toBeGreaterThanOrEqual(52);
  expect(mainSurfaceMetrics.thHeight).toBeGreaterThanOrEqual(56);
  expect(mainSurfaceMetrics.clippedButtons).toEqual([]);

  // Expand the turn steps, verify tool summary scaling, then open the right-hand Changes diff panel.
  await page.getByRole('button', { name: 'Expand steps' }).click();
  const editLine = page
    .locator('button', { hasText: 'Edit' })
    .filter({ hasText: 'packages/web-shell/client/App.module.css' })
    .first();
  await expect(editLine).toBeVisible();
  const editLineFont = await editLine.evaluate((el) => {
    const label = Array.from(el.querySelectorAll<HTMLElement>('span')).find(
      (s) => s.textContent?.includes('App.module.css'),
    );
    return parseFloat(getComputedStyle(label ?? el).fontSize);
  });
  expect(editLineFont).toBeGreaterThanOrEqual(19);

  await page.getByRole('button', { name: 'Changes', exact: true }).click();
  const rightPanel = page.locator('aside[aria-label="Right panel"]');
  await expect(rightPanel).toBeVisible();
  await rightPanel
    .getByRole('button', { name: 'packages/web-shell/client/App.module.css' })
    .click();
  await expect(rightPanel.locator('.cm-editor').first()).toBeVisible();

  const rightPanelMetrics = await rightPanel.evaluate((panel) => {
    const fileBadge = Array.from(
      panel.querySelectorAll<HTMLElement>('span'),
    ).find((el) => el.textContent?.trim() === 'CSS');
    const cmEditor = panel.querySelector<HTMLElement>('.cm-editor');
    return {
      pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      badgeFont: fileBadge
        ? parseFloat(getComputedStyle(fileBadge).fontSize)
        : 0,
      badgeClipped: fileBadge
        ? fileBadge.scrollHeight > fileBadge.clientHeight + 2
        : false,
      cmFont: cmEditor ? parseFloat(getComputedStyle(cmEditor).fontSize) : 0,
    };
  });

  expect(rightPanelMetrics.pageOverflowX).toBeLessThanOrEqual(1);
  expect(rightPanelMetrics.badgeFont).toBeGreaterThanOrEqual(18);
  expect(rightPanelMetrics.badgeClipped).toBe(false);
  expect(rightPanelMetrics.cmFont).toBeGreaterThanOrEqual(18);

  // 3. Open the real HelpDialog via /help to verify portal variable sync, contrast, and anti-clipping.
  await submitCommand(page, '/help');
  const dialog = page.locator('[data-web-shell-portal-root] [role="dialog"]');
  await expect(dialog).toBeVisible();

  await expect
    .poll(async () =>
      dialog.evaluate((el) => {
        const title = el.querySelector<HTMLElement>(
          '[data-slot="dialog-title"]',
        );
        return title ? parseFloat(getComputedStyle(title).fontSize) : 0;
      }),
    )
    .toBeCloseTo(22.4, 0);

  const dialogMetrics = await dialog.evaluate((el) => {
    const style = getComputedStyle(el);
    const title = el.querySelector<HTMLElement>('[data-slot="dialog-title"]');
    const titleStyle = title ? getComputedStyle(title) : null;
    const clipped: string[] = [];
    if (title && title.scrollHeight > title.clientHeight + 2) {
      clipped.push(`title(${title.scrollHeight}>${title.clientHeight})`);
    }
    for (const btn of el.querySelectorAll<HTMLElement>('button')) {
      if (btn.clientHeight > 0 && btn.scrollHeight > btn.clientHeight + 2) {
        clipped.push(
          `${btn.textContent?.trim().slice(0, 24)}(${btn.scrollHeight}>${btn.clientHeight})`,
        );
      }
    }
    return {
      bg: style.getPropertyValue('--background').trim(),
      mutedFg: style.getPropertyValue('--muted-foreground').trim(),
      titleFont: titleStyle ? parseFloat(titleStyle.fontSize) : 0,
      titleLineHeight: titleStyle ? parseFloat(titleStyle.lineHeight) : 0,
      dialogOverflowX: el.scrollWidth - el.clientWidth,
      pageOverflowX: document.documentElement.scrollWidth - window.innerWidth,
      clipped,
    };
  });

  expect(
    wcagContrastHex(dialogMetrics.mutedFg, dialogMetrics.bg),
  ).toBeGreaterThanOrEqual(6.0);
  expect(dialogMetrics.titleFont).toBeCloseTo(22.4, 0);
  expect(dialogMetrics.titleLineHeight).toBeGreaterThanOrEqual(30);
  expect(dialogMetrics.dialogOverflowX).toBeLessThanOrEqual(2);
  expect(dialogMetrics.pageOverflowX).toBeLessThanOrEqual(1);
  expect(dialogMetrics.clipped).toEqual([]);
});
