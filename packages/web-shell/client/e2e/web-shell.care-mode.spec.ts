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

async function openCareModeSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
  options: { theme?: 'light' | 'dark'; language?: string } = {},
): Promise<void> {
  const theme = options.theme ?? 'light';
  const language = options.language ?? 'zh-CN';
  const baseURL = testInfo.project.use.baseURL;
  if (!baseURL) {
    throw new Error('Playwright baseURL is required');
  }
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.addInitScript((themeId) => {
    window.localStorage.setItem('qwen-code-web-shell-theme', themeId);
  }, theme);
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=${theme}&lang=${language}`,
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

/**
 * WCAG contrast ratio between an element's text colour and the first opaque
 * background behind it. Measured in-page so the AAA claim is a real number
 * rather than a token-name assertion.
 */
async function measureTextContrast(
  page: Page,
  selector: string,
): Promise<number> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) throw new Error(`contrast target missing: ${sel}`);
    const parse = (value: string): [number, number, number, number] => {
      const nums = value.match(/[\d.]+/g)?.map(Number) ?? [];
      return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 1];
    };
    const luminance = (rgb: [number, number, number, number]) => {
      const channel = (c: number) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return (
        0.2126 * channel(rgb[0]) +
        0.7152 * channel(rgb[1]) +
        0.0722 * channel(rgb[2])
      );
    };
    const fg = parse(getComputedStyle(el).color);
    let node: HTMLElement | null = el;
    let bg: [number, number, number, number] = [255, 255, 255, 1];
    while (node) {
      const candidate = parse(getComputedStyle(node).backgroundColor);
      if (candidate[3] > 0.95) {
        bg = candidate;
        break;
      }
      node = node.parentElement;
    }
    const a = luminance(fg);
    const b = luminance(bg);
    const [hi, lo] = a > b ? [a, b] : [b, a];
    return (hi + 0.05) / (lo + 0.05);
  }, selector);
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

  test('upgrades typography, contrast, >=44px hitboxes, always-visible actions, Slice 1 scale synergy, persistence, and zero overflow @smoke', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(false);
    await openCareModeSession(page, scenario, testInfo);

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

  test('enlarges approval confirmation/rejection buttons to >= 44px in Care Mode @smoke', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(true);
    await page.addInitScript(() => {
      window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    });
    await openCareModeSession(page, scenario, testInfo);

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

  for (const arm of [
    { theme: 'light' as const, language: 'zh-CN', dir: 'ltr' },
    { theme: 'dark' as const, language: 'ar', dir: 'rtl' },
  ]) {
    test(`meets AAA text contrast, >=44px targets and RTL-safe switch geometry in ${arm.theme}/${arm.language} @smoke`, async ({
      page,
    }, testInfo) => {
      const scenario = createCareModeScenario(false);
      await page.addInitScript(() => {
        window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
      });
      await openCareModeSession(page, scenario, testInfo, {
        theme: arm.theme,
        language: arm.language,
      });
      await page.mouse.move(4, 4);

      const root = page.locator('[data-web-shell-root][data-web-shell-shadcn]');
      await expect(root).toHaveAttribute('data-web-shell-care-mode', 'true');
      await expect(root).toHaveAttribute('dir', arm.dir);
      await expect(
        page.locator('[data-web-shell-portal-root]').first(),
      ).toHaveAttribute('data-web-shell-care-mode', 'true');
      const rootClasses =
        (await root.getAttribute('class'))?.split(/\s+/) ?? [];
      expect(rootClasses.includes('dark')).toBe(arm.theme === 'dark');

      // WCAG AAA for normal text is 7:1. Measure it, do not assert token names.
      const bodyContrast = await measureTextContrast(
        page,
        '[data-markdown-source="assistant"] p',
      );
      const timeContrast = await measureTextContrast(
        page,
        '[data-web-shell-message-footer-time]',
      );
      console.log(
        'CARE_MODE_CONTRAST',
        JSON.stringify({ theme: arm.theme, bodyContrast, timeContrast }),
      );
      expect(bodyContrast).toBeGreaterThanOrEqual(7);
      expect(timeContrast).toBeGreaterThanOrEqual(7);

      const metrics = await page.evaluate(() => {
        const p = document.querySelector<HTMLElement>(
          '[data-markdown-source="assistant"] p',
        )!;
        const footer = document.querySelector<HTMLElement>(
          '[data-web-shell-message-footer]',
        )!;
        const rect = (sel: string) => {
          const el = document.querySelector<HTMLElement>(sel);
          return el ? el.getBoundingClientRect() : null;
        };
        const chevron = document.querySelector<HTMLElement>(
          '[data-web-shell-thinking-chevron]',
        );
        const thinkingToggle = document.querySelector<HTMLElement>(
          '[data-web-shell-message-row] button[aria-expanded]',
        );
        const rootEl = document.querySelector<HTMLElement>(
          '[data-web-shell-root]',
        )!;
        const pStyle = getComputedStyle(p);
        return {
          fontSize: parseFloat(pStyle.fontSize),
          lineRatio:
            parseFloat(pStyle.lineHeight) / parseFloat(pStyle.fontSize),
          footerOpacity: getComputedStyle(footer).opacity,
          submit: rect('[data-web-shell-composer-submit]'),
          copy: rect('[data-web-shell-message-footer] button'),
          hasChevron: chevron !== null,
          hasThinkingToggle: thinkingToggle !== null,
          chevronOpacity: chevron ? getComputedStyle(chevron).opacity : null,
          thinkingToggleHeight: thinkingToggle
            ? thinkingToggle.getBoundingClientRect().height
            : null,
          docOverflow:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
          rootOverflow: rootEl.scrollWidth - rootEl.clientWidth,
        };
      });
      console.log(
        'CARE_MODE_THEME_METRICS',
        JSON.stringify({ theme: arm.theme, ...metrics }),
      );
      expect(metrics.fontSize).toBeGreaterThanOrEqual(17.5);
      expect(metrics.lineRatio).toBeGreaterThanOrEqual(1.7);
      expect(metrics.footerOpacity).toBe('1');
      // The thinking summary only renders when the turn carries a thinking
      // block; assert the chevron/toggle whenever the scenario produced one.
      if (metrics.hasChevron) {
        expect(metrics.chevronOpacity).toBe('1');
      }
      if (metrics.hasThinkingToggle) {
        expect(metrics.thinkingToggleHeight!).toBeGreaterThanOrEqual(43.5);
      }
      expect(metrics.submit!.height).toBeGreaterThanOrEqual(43.5);
      expect(metrics.copy!.height).toBeGreaterThanOrEqual(43.5);
      expect(metrics.copy!.width).toBeGreaterThanOrEqual(43.5);
      expect(metrics.docOverflow).toBeLessThanOrEqual(1);
      expect(metrics.rootOverflow).toBeLessThanOrEqual(1);

      await maybeCapture(page, `after-chat-${arm.theme}-${arm.language}.png`);

      // :focus-visible only matches keyboard focus, so drive real Tab presses
      // and measure the ring instead of trusting the declared outline width.
      // The composer auto-focuses on mount and CodeMirror consumes Tab, so park
      // focus on the header pill first and Tab away from it.
      await page
        .locator('[data-web-shell-care-mode-quick-toggle]')
        .first()
        .focus();
      const focusTrail: string[] = [];
      let ring: { width: number; style: string; tag: string } | null = null;
      for (let i = 0; i < 25 && ring === null; i += 1) {
        await page.keyboard.press('Tab');
        const probe = await page.evaluate(() => {
          const el = document.activeElement as HTMLElement | null;
          if (!el) return null;
          const s = getComputedStyle(el);
          return {
            width: parseFloat(s.outlineWidth),
            style: s.outlineStyle,
            tag: el.tagName.toLowerCase(),
            inRoot: el.closest('[data-web-shell-root]') !== null,
            label: (el.getAttribute('aria-label') ?? el.textContent ?? '')
              .trim()
              .slice(0, 24),
          };
        });
        if (!probe) continue;
        focusTrail.push(`${probe.tag}:${probe.label}:${probe.style}`);
        if (probe.inRoot && probe.style !== 'none' && probe.width > 0) {
          ring = { width: probe.width, style: probe.style, tag: probe.tag };
        }
      }
      console.log(
        'CARE_MODE_FOCUS_RING',
        JSON.stringify({
          theme: arm.theme,
          ring,
          trail: focusTrail.slice(0, 8),
        }),
      );
      expect(ring).not.toBeNull();
      expect(ring!.width).toBeGreaterThanOrEqual(2.5);

      // Compact view collapses the turn into a div[role=button] summary row, so
      // the thinking header (chevron + translate) only mounts after expanding
      // it. Prove both the row's hit target and the revealed controls.
      const turnRow = page
        .locator(
          '[data-web-shell-message-row] [role="button"][aria-expanded="false"]',
        )
        .first();
      await expect(turnRow).toHaveCount(1, { timeout: 10_000 });
      const turnRowBox = await turnRow.boundingBox();
      console.log(
        'CARE_MODE_TURN_ROW',
        JSON.stringify({ theme: arm.theme, height: turnRowBox!.height }),
      );
      expect(turnRowBox!.height).toBeGreaterThanOrEqual(43.5);
      await turnRow.click();
      const chevron = page.locator('[data-web-shell-thinking-chevron]').first();
      await expect(chevron).toHaveCount(1, { timeout: 10_000 });
      await page.mouse.move(4, 4);
      await expect(chevron).toHaveCSS('opacity', '1');
      const thinkingHeader = page
        .locator('[data-web-shell-message-row] button[aria-expanded]')
        .first();
      await expect(thinkingHeader).toHaveCount(1, { timeout: 10_000 });
      const headerBox = await thinkingHeader.boundingBox();
      expect(headerBox!.height).toBeGreaterThanOrEqual(43.5);
      const overflowAfterExpand = await page.evaluate(() => {
        const rootEl = document.querySelector<HTMLElement>(
          '[data-web-shell-root]',
        )!;
        return {
          doc:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
          root: rootEl.scrollWidth - rootEl.clientWidth,
        };
      });
      console.log(
        'CARE_MODE_EXPANDED',
        JSON.stringify({
          theme: arm.theme,
          headerHeight: headerBox!.height,
          ...overflowAfterExpand,
        }),
      );
      expect(overflowAfterExpand.doc).toBeLessThanOrEqual(1);
      expect(overflowAfterExpand.root).toBeLessThanOrEqual(1);
      await maybeCapture(
        page,
        `after-thinking-${arm.theme}-${arm.language}.png`,
      );

      // The RTL switch arm uses a mirrored translate; prove the thumb stays
      // inside the track in both directions instead of trusting the CSS.
      await page
        .getByRole('button', { name: /设置|الإعدادات/ })
        .first()
        .click();
      const nav = page.getByRole('navigation', { name: /设置|الإعدادات/ });
      await expect(nav).toBeVisible();
      await nav.getByRole('button', { name: /界面|الواجهة/ }).click();
      const careSwitch = page.locator('[data-web-shell-care-mode-switch]');
      await expect(careSwitch).toHaveAttribute('aria-checked', 'true');
      const geometry = await page.evaluate(() => {
        const sw = document.querySelector<HTMLElement>(
          '[data-web-shell-care-mode-switch]',
        )!;
        const thumb = sw.querySelector<HTMLElement>(
          '[data-slot="switch-thumb"]',
        )!;
        const a = sw.getBoundingClientRect();
        const b = thumb.getBoundingClientRect();
        return {
          inside: b.left >= a.left - 0.5 && b.right <= a.right + 0.5,
          offsetFromStart: b.left - a.left,
          trackWidth: a.width,
          thumbWidth: b.width,
        };
      });
      console.log(
        'CARE_MODE_SWITCH_GEOMETRY',
        JSON.stringify({ dir: arm.dir, ...geometry }),
      );
      expect(geometry.inside).toBe(true);
      // Checked thumb must sit at the trailing end, mirrored under RTL.
      expect(geometry.offsetFromStart).toBeGreaterThan(
        geometry.trackWidth / 2 - geometry.thumbWidth,
      );
      await maybeCapture(
        page,
        `after-settings-${arm.theme}-${arm.language}.png`,
      );
    });
  }
});
