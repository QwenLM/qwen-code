import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DaemonSettingDescriptor } from '@qwen-code/sdk/daemon';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  thoughtTextEvent,
  turnCompleteEvent,
  userTextEvent,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const CAPTURE_DIR = process.env['CAPTURE_CARE_MODE_DIR'];

function buildCareModeSettings(): DaemonSettingDescriptor[] {
  return [
    {
      key: 'ui.theme',
      type: 'string',
      label: 'Theme',
      category: 'UI',
      requiresRestart: false,
      default: 'Qwen Light',
      values: { effective: 'Qwen Light' },
    },
    {
      key: 'general.language',
      type: 'enum',
      label: 'Language',
      category: 'General',
      requiresRestart: false,
      default: 'zh-CN',
      values: { effective: 'zh-CN' },
      options: [
        { value: 'en', label: 'English' },
        { value: 'zh-CN', label: '简体中文' },
      ],
    },
  ];
}

function createCareModeScenario(
  includeApproval = false,
): WebShellDaemonScenario {
  const sessionId = 'care-mode-session';
  const workspaceCwd = '/workspace/family-assistant';
  const events = [
    userTextEvent('你好，能帮我整理一份每天吃降压药和散步的时间提醒吗？', {
      id: 1,
      sessionId,
    }),
    thoughtTextEvent(
      '用户希望获得清晰易读的日常服药与散步安排。用简明的小标题、加粗时间点和分条清单来排版，方便长辈一眼看清。',
      { id: 2, sessionId },
    ),
    assistantTextEvent(
      [
        '## 每日健康提醒清单',
        '',
        '按您的作息，为您整理了一份清晰好记的时间表：',
        '',
        '1. **早晨 07:30**：起床喝一杯温开水，测量一次血压并记录。',
        '2. **早晨 08:00**：早饭后按医嘱服用晨间降压药，不要空腹漏服。',
        '3. **上午 09:30**：天气晴朗时出门慢走 20–30 分钟，注意防风保暖。',
        '4. **傍晚 18:30**：晚饭后休息半小时，室内伸展或楼下散步 15 分钟。',
      ].join('\n'),
      { id: 3, sessionId },
    ),
    turnCompleteEvent('care-mode-prompt-1', { id: 4, sessionId }),
    userTextEvent('如果明天降温下雨，户外散步怎么调整比较安全？', {
      id: 5,
      sessionId,
    }),
    assistantTextEvent(
      '降温雨天建议改为室内活动：早晚在客厅慢走 10 分钟，或做轻柔的肩颈伸展，避免受凉滑倒。',
      { id: 6, sessionId },
    ),
    turnCompleteEvent('care-mode-prompt-2', { id: 7, sessionId }),
  ];

  if (includeApproval) {
    events.push(
      userTextEvent('帮我把这份清单保存到桌面备忘录文件里。', {
        id: 8,
        sessionId,
      }),
      permissionRequestEvent('care-mode-perm-1', {
        id: 9,
        sessionId,
        toolCall: {
          name: 'WriteFile',
          title: '写入桌面提醒文件 ~/Desktop/健康提醒.md',
          input: { file_path: '~/Desktop/健康提醒.md' },
        },
      }),
    );
  }

  return createWebShellDaemonScenario({
    sessionId,
    workspaceCwd,
    displayName: '每日降压药与散步时间提醒',
    capabilities: {
      features: ['session_events', 'workspace_settings'],
    },
    settings: {
      settings: buildCareModeSettings(),
    },
    voice: {
      enabled: true,
      voiceModel: 'qwen-asr',
    },
    events,
    sessions: [
      {
        sessionId,
        workspaceCwd,
        displayName: '每日降压药与散步时间提醒',
        updatedAt: '2026-12-14T09:00:00.000Z',
        createdAt: '2026-12-14T08:50:00.000Z',
        clientCount: 1,
        hasActivePrompt: includeApproval,
      },
      {
        sessionId: 'care-mode-session-2',
        workspaceCwd,
        displayName: '手机字体放大设置指南',
        updatedAt: '2026-12-13T18:20:00.000Z',
        createdAt: '2026-12-13T18:10:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
    ],
  });
}

async function openLightZhSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<void> {
  const baseURL = testInfo.project.use.baseURL;
  if (!baseURL) {
    throw new Error('Playwright baseURL is required');
  }
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.addInitScript(() => {
    window.localStorage.setItem('qwen-code-web-shell-theme', 'light');
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=light&lang=zh-CN`,
  );
  await expect(
    page.locator(
      '[data-web-shell-root][data-web-shell-shadcn]:not([data-web-shell-gate])',
    ),
  ).toBeVisible({ timeout: 45_000 });
  const connection = await daemon.sse.waitForConnection(scenario.sessionId, {
    timeout: 45_000,
  });
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(
    page.locator('[data-markdown-source="assistant"]').first(),
  ).toContainText('每日健康提醒清单');
}

async function maybeCapture(page: Page, filename: string): Promise<void> {
  if (!CAPTURE_DIR) return;
  mkdirSync(CAPTURE_DIR, { recursive: true });
  await page.screenshot({
    path: join(CAPTURE_DIR, filename),
    animations: 'disabled',
  });
}

test.describe('Web Shell Care Mode real browser rendering', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test.setTimeout(120_000);

  test('upgrades typography, contrast, >=44px hitboxes, always-visible actions, Slice 1 scale synergy, persistence, and zero overflow', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(false);
    await openLightZhSession(page, scenario, testInfo);

    // Keep pointer at top-left so hover-only controls are genuinely non-hovered.
    await page.mouse.move(4, 4);

    const root = page.locator('[data-web-shell-root][data-web-shell-shadcn]');
    const portalRoot = page.locator('[data-web-shell-portal-root]').first();
    const assistantParagraph = page
      .locator('[data-markdown-source="assistant"] p')
      .first();
    const messageFooter = page
      .locator('[data-web-shell-message-row] [class*="messageFooter"]')
      .first();
    const submitButton = page.locator('[data-web-shell-composer-submit]');

    await expect(root).not.toHaveAttribute('data-web-shell-care-mode', 'true');
    await expect(portalRoot).not.toHaveAttribute(
      'data-web-shell-care-mode',
      'true',
    );

    const beforeMetrics = await page.evaluate(() => {
      const p = document.querySelector<HTMLElement>(
        '[data-markdown-source="assistant"] p',
      )!;
      const footer = document.querySelector<HTMLElement>(
        '[data-web-shell-message-row] [class*="messageFooter"]',
      )!;
      const submit = document.querySelector<HTMLElement>(
        '[data-web-shell-composer-submit]',
      )!;
      const voiceBtn = document.querySelector<HTMLElement>(
        '[data-web-shell-composer] button[class*="iconBtn"]',
      );
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const pStyle = getComputedStyle(p);
      const footerStyle = getComputedStyle(footer);
      return {
        fontSize: parseFloat(pStyle.fontSize),
        lineHeight: parseFloat(pStyle.lineHeight),
        footerOpacity: footerStyle.opacity,
        submitHeight: submit.getBoundingClientRect().height,
        voiceHeight: voiceBtn ? voiceBtn.getBoundingClientRect().height : null,
        mutedFg: getComputedStyle(rootEl)
          .getPropertyValue('--muted-foreground')
          .trim(),
        border: getComputedStyle(rootEl).getPropertyValue('--border').trim(),
      };
    });

    expect(beforeMetrics.fontSize).toBeLessThan(16);
    expect(beforeMetrics.footerOpacity).toBe('0');
    await maybeCapture(page, 'before-chat-light.png');

    // Open Settings -> UI category.
    const settingsButton = page
      .getByRole('button', { name: /设置|Settings/ })
      .first();
    await settingsButton.click();
    const settingsNav = page.getByRole('navigation', { name: /设置|Settings/ });
    await expect(settingsNav).toBeVisible();
    await settingsNav.getByRole('button', { name: /界面|UI/ }).click();

    const careCard = page.locator('[data-web-shell-care-mode-card]');
    const careSwitch = page.locator('[data-web-shell-care-mode-switch]');
    const toolbarQuickToggle = page
      .locator('[data-web-shell-care-mode-quick-toggle]')
      .first();
    await expect(careCard).toBeVisible();
    await expect(careSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(toolbarQuickToggle).toBeVisible();
    await maybeCapture(page, 'before-settings-light.png');

    // Enable Care Mode from the Settings card switch.
    await careSwitch.click();
    await expect(careSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(root).toHaveAttribute('data-web-shell-care-mode', 'true');
    await expect(portalRoot).toHaveAttribute(
      'data-web-shell-care-mode',
      'true',
    );
    expect(
      await page.evaluate(() =>
        window.localStorage.getItem('qwen-code-web-shell-care-mode'),
      ),
    ).toBe('true');

    // Verify Settings controls meet >= 43.5px height and zero horizontal overflow.
    const settingsMetrics = await page.evaluate(() => {
      const quickBtn = document.querySelector<HTMLElement>(
        '[data-web-shell-care-mode-quick-toggle]',
      )!;
      const searchInput = document.querySelector<HTMLElement>(
        'input[data-slot="input"]',
      )!;
      const careSwitchEl = document.querySelector<HTMLElement>(
        '[data-web-shell-care-mode-switch]',
      )!;
      const careThumbEl = careSwitchEl.querySelector<HTMLElement>(
        '[data-slot="switch-thumb"]',
      )!;
      const switchRect = careSwitchEl.getBoundingClientRect();
      const thumbRect = careThumbEl.getBoundingClientRect();
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root]',
      )!;
      return {
        quickBtnHeight: quickBtn.getBoundingClientRect().height,
        searchInputHeight: searchInput.getBoundingClientRect().height,
        thumbInsideSwitch:
          thumbRect.left >= switchRect.left - 0.5 &&
          thumbRect.right <= switchRect.right + 0.5,
        docOverflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        rootOverflow: rootEl.scrollWidth - rootEl.clientWidth,
      };
    });
    expect(settingsMetrics.quickBtnHeight).toBeGreaterThanOrEqual(43.5);
    expect(settingsMetrics.searchInputHeight).toBeGreaterThanOrEqual(43.5);
    expect(settingsMetrics.thumbInsideSwitch).toBe(true);
    expect(settingsMetrics.docOverflow).toBeLessThanOrEqual(1);
    expect(settingsMetrics.rootOverflow).toBeLessThanOrEqual(1);
    await maybeCapture(page, 'after-settings-light.png');

    // Return to the chat view via the Settings back button.
    await page
      .getByRole('button', { name: /返回|Back/ })
      .first()
      .click();
    await expect(assistantParagraph).toBeVisible();
    await page.mouse.move(4, 4);

    await expect(messageFooter).toHaveCSS('opacity', '1');
    const headerQuickToggle = page
      .locator('[data-web-shell-care-mode-quick-toggle]')
      .first();
    await expect(headerQuickToggle).toBeVisible();

    const afterMetrics = await page.evaluate(() => {
      const p = document.querySelector<HTMLElement>(
        '[data-markdown-source="assistant"] p',
      )!;
      const cmContent = document.querySelector<HTMLElement>(
        '[data-web-shell-composer-editor] .cm-content',
      );
      const footer = document.querySelector<HTMLElement>(
        '[data-web-shell-message-row] [class*="messageFooter"]',
      )!;
      const copyBtn = footer.querySelector<HTMLElement>('button')!;
      const thinkingBtn = document.querySelector<HTMLElement>(
        '[data-web-shell-message-row] button[aria-expanded]',
      );
      const submit = document.querySelector<HTMLElement>(
        '[data-web-shell-composer-submit]',
      )!;
      const voiceBtn = document.querySelector<HTMLElement>(
        '[data-web-shell-composer] button[class*="iconBtn"]',
      );
      const headerToggle = document.querySelector<HTMLElement>(
        '[data-web-shell-care-mode-quick-toggle]',
      )!;
      const sessionTitle = document.querySelector<HTMLElement>(
        '[data-web-shell-session-title]',
      )!;
      const sessionRow =
        sessionTitle.closest<HTMLElement>('[role="button"]') ??
        sessionTitle.parentElement!;
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const pStyle = getComputedStyle(p);
      const footerStyle = getComputedStyle(footer);
      return {
        fontSize: parseFloat(pStyle.fontSize),
        lineHeight: parseFloat(pStyle.lineHeight),
        composerFontSize: cmContent
          ? parseFloat(getComputedStyle(cmContent).fontSize)
          : null,
        footerOpacity: footerStyle.opacity,
        footerPointerEvents: footerStyle.pointerEvents,
        copyBtnHeight: copyBtn.getBoundingClientRect().height,
        copyBtnWidth: copyBtn.getBoundingClientRect().width,
        thinkingBtnHeight: thinkingBtn
          ? thinkingBtn.getBoundingClientRect().height
          : null,
        submitHeight: submit.getBoundingClientRect().height,
        submitWidth: submit.getBoundingClientRect().width,
        voiceHeight: voiceBtn ? voiceBtn.getBoundingClientRect().height : null,
        headerToggleHeight: headerToggle.getBoundingClientRect().height,
        sessionRowHeight: sessionRow.getBoundingClientRect().height,
        docOverflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        rootOverflow: rootEl.scrollWidth - rootEl.clientWidth,
        mutedFg: getComputedStyle(rootEl)
          .getPropertyValue('--muted-foreground')
          .trim(),
        border: getComputedStyle(rootEl).getPropertyValue('--border').trim(),
      };
    });

    console.log('CARE_MODE_BEFORE_METRICS', JSON.stringify(beforeMetrics));
    console.log('CARE_MODE_AFTER_METRICS', JSON.stringify(afterMetrics));

    expect(afterMetrics.fontSize).toBeGreaterThanOrEqual(17.5);
    expect(
      afterMetrics.lineHeight / afterMetrics.fontSize,
    ).toBeGreaterThanOrEqual(1.7);
    if (afterMetrics.composerFontSize !== null) {
      expect(afterMetrics.composerFontSize).toBeGreaterThanOrEqual(17.5);
    }
    expect(afterMetrics.footerOpacity).toBe('1');
    expect(afterMetrics.footerPointerEvents).not.toBe('none');
    expect(afterMetrics.copyBtnHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.copyBtnWidth).toBeGreaterThanOrEqual(43.5);
    if (afterMetrics.thinkingBtnHeight !== null) {
      expect(afterMetrics.thinkingBtnHeight).toBeGreaterThanOrEqual(43.5);
    }
    expect(afterMetrics.submitHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.submitWidth).toBeGreaterThanOrEqual(43.5);
    if (afterMetrics.voiceHeight !== null) {
      expect(afterMetrics.voiceHeight).toBeGreaterThanOrEqual(43.5);
    }
    expect(afterMetrics.headerToggleHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.sessionRowHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.docOverflow).toBeLessThanOrEqual(1);
    expect(afterMetrics.rootOverflow).toBeLessThanOrEqual(1);
    expect(afterMetrics.mutedFg).not.toBe(beforeMetrics.mutedFg);
    expect(afterMetrics.border).not.toBe(beforeMetrics.border);

    await maybeCapture(page, 'after-chat-light.png');

    // Verify Slice 1 synergy: larger --web-shell-font-scale (1.5 -> 21px) is honored without double scaling.
    const scaledFontSize = await page.evaluate(() => {
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const p = document.querySelector<HTMLElement>(
        '[data-markdown-source="assistant"] p',
      )!;
      rootEl.style.setProperty('--web-shell-font-scale', '1.5');
      const result = parseFloat(getComputedStyle(p).fontSize);
      rootEl.style.removeProperty('--web-shell-font-scale');
      return result;
    });
    console.log('CARE_MODE_SLICE1_SYNERGY_1_5X_PX', scaledFontSize);
    expect(scaledFontSize).toBeGreaterThanOrEqual(20.5);
    expect(scaledFontSize).toBeLessThanOrEqual(21.5);

    // Reload and verify Care Mode persists on both root and portal-root.
    await page.reload();
    await expect(root).toHaveAttribute('data-web-shell-care-mode', 'true');
    await expect(portalRoot).toHaveAttribute(
      'data-web-shell-care-mode',
      'true',
    );

    // Turn off via the chat header quick toggle and verify clean teardown.
    await page
      .locator('[data-web-shell-care-mode-quick-toggle]')
      .first()
      .click();
    await expect(root).not.toHaveAttribute('data-web-shell-care-mode', 'true');
    await expect(portalRoot).not.toHaveAttribute(
      'data-web-shell-care-mode',
      'true',
    );
    expect(
      await page.evaluate(() =>
        window.localStorage.getItem('qwen-code-web-shell-care-mode'),
      ),
    ).toBeNull();
    await expect(submitButton).toBeVisible();
  });

  test('enlarges approval confirmation/rejection buttons to >= 44px in Care Mode', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(true);
    await page.addInitScript(() => {
      window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    });
    await openLightZhSession(page, scenario, testInfo);

    const panel = page.locator('[data-web-shell-permission-panel]');
    await expect(panel).toBeVisible();

    const optionHeights = await panel
      .locator('[data-web-shell-permission-option], button')
      .evaluateAll((nodes) =>
        nodes
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          })
          .map((node) => node.getBoundingClientRect().height),
      );
    console.log('CARE_MODE_APPROVAL_HEIGHTS', JSON.stringify(optionHeights));
    expect(optionHeights.length).toBeGreaterThanOrEqual(2);
    for (const height of optionHeights) {
      expect(height).toBeGreaterThanOrEqual(43.5);
    }
  });
});
