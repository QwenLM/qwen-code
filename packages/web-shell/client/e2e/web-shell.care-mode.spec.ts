import { openSidebarSettings } from './utils/sidebar';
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
      features: [
        'session_events',
        'workspace_settings',
        'voice_transcribe',
        'workspace_voice',
        'session_turn_feedback',
        'session_title_suggestion',
      ],
    },
    settings: {
      settings: buildCareModeSettings(),
    },
    voice: {
      enabled: true,
      mode: 'tap',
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
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('2d canvas context unavailable');
    const parse = (value: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = '#000000';
      ctx.fillStyle = value;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0], data[1], data[2], data[3] / 255];
    };
    const luminance = (rgb: [number, number, number]) => {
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
    const blend = (
      top: [number, number, number, number],
      bottom: [number, number, number],
    ): [number, number, number] => {
      const alpha = top[3];
      return [
        top[0] * alpha + bottom[0] * (1 - alpha),
        top[1] * alpha + bottom[1] * (1 - alpha),
        top[2] * alpha + bottom[2] * (1 - alpha),
      ];
    };

    const backgroundLayers: Array<[number, number, number, number]> = [];
    let node: HTMLElement | null = el;
    while (node) {
      const layer = parse(getComputedStyle(node).backgroundColor);
      if (layer[3] > 0) backgroundLayers.push(layer);
      node = node.parentElement;
    }
    let background: [number, number, number] = [255, 255, 255];
    for (const layer of backgroundLayers.reverse()) {
      background = blend(layer, background);
    }

    let effectiveOpacity = 1;
    for (
      let current: HTMLElement | null = el;
      current;
      current = current.parentElement
    ) {
      const opacity = Number.parseFloat(getComputedStyle(current).opacity);
      if (Number.isFinite(opacity)) effectiveOpacity *= opacity;
    }

    const foreground = parse(getComputedStyle(el).color);
    const compositedForeground = blend(
      [
        foreground[0],
        foreground[1],
        foreground[2],
        foreground[3] * effectiveOpacity,
      ],
      background,
    );
    const a = luminance(compositedForeground);
    const b = luminance(background);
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
    await page
      .locator('[data-web-shell-composer-editor] .cm-content')
      .fill('Draft');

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
    await openSidebarSettings(page);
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

    // Expand the collapsed turn summary so the thinking toggle button is
    // genuinely mounted and asserted (never silently skipped).
    const collapsedTurnRow = page
      .locator(
        '[data-web-shell-message-row] [role="button"][aria-expanded="false"]',
      )
      .first();
    await expect(collapsedTurnRow).toBeVisible({ timeout: 10_000 });
    await collapsedTurnRow.click();
    await expect(
      page
        .locator('[data-web-shell-message-row] button[aria-expanded]')
        .first(),
    ).toBeVisible({ timeout: 10_000 });
    await page.mouse.move(4, 4);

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
      const portalEl = document.querySelector<HTMLElement>(
        '[data-web-shell-portal-root]',
      )!;
      const rootStyle = getComputedStyle(rootEl);
      const portalStyle = getComputedStyle(portalEl);
      const pStyle = getComputedStyle(p);
      const footerStyle = getComputedStyle(footer);
      return {
        fontSize: parseFloat(pStyle.fontSize),
        lineHeight: parseFloat(pStyle.lineHeight),
        rootFontScale: parseFloat(
          rootStyle.getPropertyValue('--web-shell-font-scale').trim(),
        ),
        portalFontScale: parseFloat(
          portalStyle.getPropertyValue('--web-shell-font-scale').trim(),
        ),
        rootTextBase: parseFloat(
          rootStyle.getPropertyValue('--web-shell-text-base').trim(),
        ),
        rootFontScalePref: rootEl.getAttribute('data-web-shell-font-scale'),
        storedFontScalePref: window.localStorage.getItem(
          'qwen-code-web-shell-font-scale',
        ),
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
        voiceWidth: voiceBtn ? voiceBtn.getBoundingClientRect().width : null,
        headerToggleHeight: headerToggle.getBoundingClientRect().height,
        sessionRowHeight: sessionRow.getBoundingClientRect().height,
        docOverflow:
          document.documentElement.scrollWidth -
          document.documentElement.clientWidth,
        rootOverflow: rootEl.scrollWidth - rootEl.clientWidth,
        mutedFg: rootStyle.getPropertyValue('--muted-foreground').trim(),
        border: rootStyle.getPropertyValue('--border').trim(),
      };
    });

    console.log('CARE_MODE_BEFORE_METRICS', JSON.stringify(beforeMetrics));
    console.log('CARE_MODE_AFTER_METRICS', JSON.stringify(afterMetrics));

    expect(afterMetrics.fontSize).toBeGreaterThanOrEqual(17.5);
    expect(afterMetrics.rootFontScale).toBeGreaterThanOrEqual(1.29);
    expect(afterMetrics.portalFontScale).toBeGreaterThanOrEqual(1.29);
    expect(afterMetrics.rootTextBase).toBeGreaterThanOrEqual(18);
    expect(afterMetrics.rootFontScalePref).toBe('standard');
    expect(afterMetrics.storedFontScalePref).toBeNull();
    expect(
      afterMetrics.lineHeight / afterMetrics.fontSize,
    ).toBeGreaterThanOrEqual(1.7);
    expect(afterMetrics.composerFontSize).not.toBeNull();
    expect(afterMetrics.composerFontSize!).toBeGreaterThanOrEqual(17.5);
    expect(afterMetrics.footerOpacity).toBe('1');
    expect(afterMetrics.footerPointerEvents).not.toBe('none');
    expect(afterMetrics.copyBtnHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.copyBtnWidth).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.thinkingBtnHeight).not.toBeNull();
    expect(afterMetrics.thinkingBtnHeight!).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.submitHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.submitWidth).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.voiceHeight).not.toBeNull();
    expect(afterMetrics.voiceHeight!).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.voiceWidth).not.toBeNull();
    expect(afterMetrics.voiceWidth!).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.headerToggleHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.sessionRowHeight).toBeGreaterThanOrEqual(43.5);
    expect(afterMetrics.docOverflow).toBeLessThanOrEqual(1);
    expect(afterMetrics.rootOverflow).toBeLessThanOrEqual(1);
    expect(afterMetrics.mutedFg).not.toBe(beforeMetrics.mutedFg);
    expect(afterMetrics.border).not.toBe(beforeMetrics.border);

    await maybeCapture(page, 'after-chat-light.png');

    // Timestamp opacity is what makes its contrast measurable at all.
    await expect(
      page.locator('[data-web-shell-message-footer-time]').first(),
    ).toHaveCSS('opacity', '1');
    const timestampContrast = await measureTextContrast(
      page,
      '[data-web-shell-message-footer-time]',
    );
    console.log(
      'CARE_MODE_TIMESTAMP_CONTRAST',
      JSON.stringify({ timestampContrast }),
    );
    expect(timestampContrast).toBeGreaterThanOrEqual(7);

    // CSS-contract probes inside the real Care Mode root: context error level,
    // FieldLabel typography, and the composer glow painting nodes.
    const componentProbes = await page.evaluate(() => {
      const root = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const contextProbe = document.createElement('span');
      contextProbe.setAttribute('data-web-shell-context-usage', '');
      const measureLevel = (level: string) => {
        const child = document.createElement('span');
        child.setAttribute('data-level', level);
        contextProbe.appendChild(child);
        const opacity = getComputedStyle(contextProbe).opacity;
        child.remove();
        return opacity;
      };
      root.appendChild(contextProbe);
      const context = {
        normal: measureLevel('normal'),
        warning: measureLevel('warning'),
        error: measureLevel('error'),
      };
      contextProbe.remove();

      const fieldLabel = document.createElement('div');
      fieldLabel.setAttribute('data-slot', 'field-label');
      fieldLabel.textContent = 'Probe';
      root.appendChild(fieldLabel);
      const fieldLabelFontSize = Number.parseFloat(
        getComputedStyle(fieldLabel).fontSize,
      );
      fieldLabel.remove();

      // The standalone shell now defaults composer glow off; attach the same
      // marker and two direct painting nodes to the real composer surface to
      // witness the Care Mode suppression selector, then clean them up.
      const glowSurface = document.querySelector<HTMLElement>(
        '[data-web-shell-composer-surface]',
      );
      const glow = { present: false, total: 0, hidden: 0 };
      if (glowSurface) {
        const hadGlowMarker = glowSurface.hasAttribute('data-dac-glow');
        if (!hadGlowMarker) glowSurface.setAttribute('data-dac-glow', '');
        const aura = document.createElement('div');
        aura.setAttribute('aria-hidden', 'true');
        const halo = document.createElement('div');
        halo.setAttribute('aria-hidden', 'true');
        glowSurface.append(aura, halo);
        const glowChildren = [aura, halo];
        glow.present = true;
        glow.total = glowChildren.length;
        glow.hidden = glowChildren.filter(
          (child) => getComputedStyle(child).display === 'none',
        ).length;
        aura.remove();
        halo.remove();
        if (!hadGlowMarker) glowSurface.removeAttribute('data-dac-glow');
      }

      // State colours and disabled dimming: a lower-specificity class must
      // win over Care Mode's structural button rules.
      const probeStyle = document.createElement('style');
      probeStyle.textContent =
        '.care-probe-active{color:rgb(51,92,255);}' +
        '.care-probe-danger{color:rgb(164,14,38);}' +
        '.care-probe-disabled:disabled{opacity:0.5;}';
      document.head.appendChild(probeStyle);
      const footer = document.querySelector<HTMLElement>(
        '[data-web-shell-message-footer]',
      )!;
      const footerProbe = document.createElement('button');
      footerProbe.className = 'care-probe-active';
      footer.appendChild(footerProbe);
      const footerStateColor = getComputedStyle(footerProbe).color;
      footerProbe.remove();

      const modeProbe = document.createElement('button');
      modeProbe.setAttribute('data-web-shell-mode-button', '');
      modeProbe.className = 'care-probe-danger';
      root.appendChild(modeProbe);
      const modeDangerColor = getComputedStyle(modeProbe).color;
      modeProbe.remove();

      const voiceProbe = document.createElement('button');
      voiceProbe.setAttribute('data-web-shell-collapsed-voice-trigger', '');
      voiceProbe.className = 'care-probe-disabled care-probe-danger';
      voiceProbe.disabled = true;
      root.appendChild(voiceProbe);
      const voiceStyle = getComputedStyle(voiceProbe);
      const voiceDisabledOpacity = voiceStyle.opacity;
      const voiceErrorColor = voiceStyle.color;
      voiceProbe.remove();
      probeStyle.remove();

      // A compact composer trigger pinned to 28px by its module class must
      // still render at the 44px floor.
      const compactModeProbe = document.createElement('button');
      compactModeProbe.setAttribute('data-web-shell-mode-button', '');
      compactModeProbe.textContent = 'M';
      compactModeProbe.style.width = '28px';
      compactModeProbe.style.maxWidth = '28px';
      compactModeProbe.style.flex = '0 0 28px';
      compactModeProbe.style.alignSelf = 'flex-start';
      root.appendChild(compactModeProbe);
      const compactRect = compactModeProbe.getBoundingClientRect();
      const compactModeSize = {
        width: compactRect.width,
        height: compactRect.height,
      };
      compactModeProbe.remove();

      // shadcn icon-size button width/height floor.
      const iconProbe = document.createElement('button');
      iconProbe.setAttribute('data-slot', 'button');
      iconProbe.setAttribute('data-size', 'icon');
      iconProbe.textContent = '+';
      // Keep the probe out of the root's flex stretch so its own min-width
      // determines the rendered box.
      iconProbe.style.alignSelf = 'flex-start';
      root.appendChild(iconProbe);
      const iconProbeRect = iconProbe.getBoundingClientRect();
      const iconButtonSize = {
        width: iconProbeRect.width,
        height: iconProbeRect.height,
      };
      iconProbe.remove();

      const railButtons = [
        ...document.querySelectorAll<HTMLElement>(
          '[data-web-shell-navigation-rail] button',
        ),
      ]
        .map((button) => button.getBoundingClientRect())
        .filter((rect) => rect.width > 0 && rect.height > 0)
        .map((rect) => ({ width: rect.width, height: rect.height }));

      return {
        context,
        fieldLabelFontSize,
        glow,
        footerStateColor,
        modeDangerColor,
        voiceDisabledOpacity,
        voiceErrorColor,
        compactModeSize,
        iconButtonSize,
        railButtons,
      };
    });
    console.log('CARE_MODE_COMPONENT_PROBES', JSON.stringify(componentProbes));
    expect(componentProbes.context.normal).toBe('0.78');
    expect(componentProbes.context.warning).toBe('1');
    expect(componentProbes.context.error).toBe('1');
    expect(componentProbes.fieldLabelFontSize).toBeGreaterThanOrEqual(17);
    expect(componentProbes.glow.present).toBe(true);
    expect(componentProbes.glow.total).toBeGreaterThanOrEqual(1);
    expect(componentProbes.glow.hidden).toBe(componentProbes.glow.total);
    expect(componentProbes.footerStateColor).toBe('rgb(51, 92, 255)');
    expect(componentProbes.modeDangerColor).toBe('rgb(164, 14, 38)');
    expect(componentProbes.voiceDisabledOpacity).toBe('0.5');
    expect(componentProbes.voiceErrorColor).toBe('rgb(164, 14, 38)');
    expect(componentProbes.compactModeSize.width).toBeGreaterThanOrEqual(43.5);
    expect(componentProbes.compactModeSize.height).toBeGreaterThanOrEqual(43.5);
    expect(componentProbes.iconButtonSize.width).toBeGreaterThanOrEqual(43.5);
    expect(componentProbes.iconButtonSize.height).toBeGreaterThanOrEqual(43.5);
    expect(componentProbes.railButtons.length).toBeGreaterThan(0);
    for (const rect of componentProbes.railButtons) {
      expect(rect.width).toBeGreaterThanOrEqual(43.5);
      expect(rect.height).toBeGreaterThanOrEqual(43.5);
    }

    // Verify Slice 1 synergy: larger --web-shell-font-scale (1.5 -> 21px) is honored without double scaling.
    const scaledFontSize = await page.evaluate(() => {
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const p = document.querySelector<HTMLElement>(
        '[data-markdown-source="assistant"] p',
      )!;
      const previousInlineScale = rootEl.style.getPropertyValue(
        '--web-shell-font-scale',
      );
      rootEl.style.setProperty('--web-shell-font-scale', '1.5');
      const result = parseFloat(getComputedStyle(p).fontSize);
      if (previousInlineScale) {
        rootEl.style.setProperty('--web-shell-font-scale', previousInlineScale);
      } else {
        rootEl.style.removeProperty('--web-shell-font-scale');
      }
      return result;
    });
    console.log('CARE_MODE_SLICE1_SYNERGY_1_5X_PX', scaledFontSize);
    expect(scaledFontSize).toBeGreaterThanOrEqual(20.5);
    expect(scaledFontSize).toBeLessThanOrEqual(21.5);

    // Reload and verify Care Mode persists on both root and portal-root,
    // keeping --web-shell-font-scale >= 1.29 while preference stays standard.
    await page.reload();
    await expect(root).toHaveAttribute('data-web-shell-care-mode', 'true');
    await expect(portalRoot).toHaveAttribute(
      'data-web-shell-care-mode',
      'true',
    );
    const reloadedScale = await page.evaluate(() => {
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      return parseFloat(
        getComputedStyle(rootEl)
          .getPropertyValue('--web-shell-font-scale')
          .trim(),
      );
    });
    expect(reloadedScale).toBeGreaterThanOrEqual(1.29);

    // Turn off via the chat header quick toggle and verify clean teardown,
    // including restoring --web-shell-font-scale to 1.0 (14px).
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
    const teardownScale = await page.evaluate(() => {
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const rootStyle = getComputedStyle(rootEl);
      return {
        scale: parseFloat(
          rootStyle.getPropertyValue('--web-shell-font-scale').trim(),
        ),
        textBase: parseFloat(
          rootStyle.getPropertyValue('--web-shell-text-base').trim(),
        ),
      };
    });
    expect(teardownScale.scale).toBeCloseTo(1, 2);
    expect(teardownScale.textBase).toBeCloseTo(14, 1);
    await expect(submitButton).toBeVisible();
  });

  test('enlarges approval confirmation/rejection buttons to >= 44px and scales ToolApproval typography in Care Mode', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(true);
    await page.addInitScript(() => {
      window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    });
    await openCareModeSession(page, scenario, testInfo);

    const panel = page.locator('[data-web-shell-permission-panel]');
    await expect(panel).toBeVisible();

    const approvalMetrics = await panel.evaluate((panelEl) => {
      const rootEl = document.querySelector<HTMLElement>(
        '[data-web-shell-root][data-web-shell-shadcn]',
      )!;
      const buttons = [
        ...panelEl.querySelectorAll<HTMLElement>(
          '[data-web-shell-permission-option], button',
        ),
      ].filter((node) => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const codeBlock = panelEl.querySelector<HTMLElement>('pre');
      const heading = panelEl.querySelector<HTMLElement>('[class*="name"]');
      return {
        rootFontScale: parseFloat(
          getComputedStyle(rootEl)
            .getPropertyValue('--web-shell-font-scale')
            .trim(),
        ),
        panelFontSize: parseFloat(getComputedStyle(panelEl).fontSize),
        headingFontSize: heading
          ? parseFloat(getComputedStyle(heading).fontSize)
          : null,
        codeFontSize: codeBlock
          ? parseFloat(getComputedStyle(codeBlock).fontSize)
          : null,
        optionHeights: buttons.map(
          (node) => node.getBoundingClientRect().height,
        ),
      };
    });
    console.log('CARE_MODE_APPROVAL_METRICS', JSON.stringify(approvalMetrics));
    expect(approvalMetrics.rootFontScale).toBeGreaterThanOrEqual(1.29);
    expect(approvalMetrics.panelFontSize).toBeGreaterThanOrEqual(16.5);
    expect(approvalMetrics.headingFontSize).not.toBeNull();
    expect(approvalMetrics.headingFontSize!).toBeGreaterThanOrEqual(16.5);
    expect(approvalMetrics.codeFontSize).not.toBeNull();
    expect(approvalMetrics.codeFontSize!).toBeGreaterThanOrEqual(15.5);
    expect(approvalMetrics.optionHeights.length).toBeGreaterThanOrEqual(2);
    for (const height of approvalMetrics.optionHeights) {
      expect(height).toBeGreaterThanOrEqual(43.5);
    }
  });

  test('keeps size="sm" DialogShell capped and carries Care Mode tokens into dialog panels', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(false);
    await page.addInitScript(() => {
      window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    });
    await openCareModeSession(page, scenario, testInfo, {
      theme: 'light',
      language: 'en',
    });
    await page.mouse.move(4, 4);

    const row = page
      .locator('[data-web-shell-session-title]', {
        hasText: '手机字体放大设置指南',
      })
      .locator('..');
    await row.hover();
    await row.getByRole('button', { name: 'More actions' }).click();
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();

    const dialog = page.locator('[data-web-shell-dialog]');
    await expect(dialog).toBeVisible();
    // Radix's data-open zoom-in-95 animation scales the panel briefly; wait
    // for it to settle before measuring rendered boxes.
    await page.waitForTimeout(300);
    const description = dialog.locator('p').first();
    await expect(description).toBeVisible();
    const metrics = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(
        '[data-web-shell-dialog]',
      )!;
      const style = getComputedStyle(panel);
      const desc = panel.querySelector<HTMLElement>('p')!;
      const buttons = [...panel.querySelectorAll<HTMLElement>('button')].map(
        (button) => {
          const rect = button.getBoundingClientRect();
          return { width: rect.width, height: rect.height };
        },
      );
      return {
        width: panel.getBoundingClientRect().width,
        viewportWidth: window.innerWidth,
        borderWidth: style.borderTopWidth,
        borderColor: style.borderTopColor,
        fontScale: parseFloat(
          style.getPropertyValue('--web-shell-font-scale').trim(),
        ),
        descriptionFontSize: parseFloat(getComputedStyle(desc).fontSize),
        mutedFg: style.getPropertyValue('--muted-foreground').trim(),
        borderToken: style.getPropertyValue('--border').trim(),
        descriptionColor: getComputedStyle(desc).color,
        buttons,
      };
    });
    console.log('CARE_MODE_DIALOG_METRICS', JSON.stringify(metrics));
    // DialogShell size="sm" caps at 420px; an unlayered max-width: 100% used
    // to stretch it to the full viewport.
    expect(metrics.width).toBeLessThanOrEqual(440);
    expect(metrics.width).toBeLessThan(metrics.viewportWidth - 100);
    expect(metrics.borderWidth).toBe('2px');
    expect(metrics.fontScale).toBeGreaterThanOrEqual(1.29);
    expect(metrics.descriptionFontSize).toBeGreaterThanOrEqual(15);
    // The dialog's own .themeLight token block must not hide the Care tokens.
    expect(metrics.borderColor).toBe('rgb(82, 89, 105)');
    expect(metrics.mutedFg).toBe('#2b313d');
    expect(metrics.borderToken).toBe('#525969');
    expect(metrics.descriptionColor).toBe('rgb(43, 49, 61)');
    expect(metrics.buttons.length).toBeGreaterThanOrEqual(2);
    for (const button of metrics.buttons) {
      expect(button.width).toBeGreaterThanOrEqual(43.5);
      expect(button.height).toBeGreaterThanOrEqual(43.5);
    }
    const titleContrast = await measureTextContrast(
      page,
      '[data-web-shell-dialog] [data-slot="dialog-title"]',
    );
    const descriptionContrast = await measureTextContrast(
      page,
      '[data-web-shell-dialog] p',
    );
    console.log(
      'CARE_MODE_DIALOG_CONTRAST',
      JSON.stringify({ titleContrast, descriptionContrast }),
    );
    expect(titleContrast).toBeGreaterThanOrEqual(7);
    expect(descriptionContrast).toBeGreaterThanOrEqual(7);
  });

  for (const arm of [
    { theme: 'light' as const, language: 'zh-CN', dir: 'ltr' },
    { theme: 'dark' as const, language: 'ar', dir: 'rtl' },
  ]) {
    test(`meets AAA text contrast, >=44px targets and RTL-safe switch geometry in ${arm.theme}/${arm.language}`, async ({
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
      await page
        .locator('[data-web-shell-composer-editor] .cm-content')
        .fill('Draft');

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
        const timeEl = document.querySelector<HTMLElement>(
          '[data-web-shell-message-footer-time]',
        )!;
        const pStyle = getComputedStyle(p);
        return {
          fontSize: parseFloat(pStyle.fontSize),
          lineRatio:
            parseFloat(pStyle.lineHeight) / parseFloat(pStyle.fontSize),
          footerOpacity: getComputedStyle(footer).opacity,
          timeOpacity: getComputedStyle(timeEl).opacity,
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
      expect(metrics.timeOpacity).toBe('1');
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
      // The composer auto-focuses on mount, so park focus on the header pill
      // first and Tab away from it.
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
      await openSidebarSettings(page);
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
      expect(geometry.inside).toBe(true);

      // Compare checked and unchecked ends on a switch that can toggle without
      // turning Care Mode off, so the mirrored travel direction is witnessed.
      const otherSwitch = page
        .locator('[data-slot="switch"]:not([data-web-shell-care-mode-switch])')
        .first();
      await expect(otherSwitch).toBeVisible();
      const measureSwitch = () =>
        otherSwitch.evaluate((sw) => {
          const thumb = sw.querySelector<HTMLElement>(
            '[data-slot="switch-thumb"]',
          )!;
          const a = sw.getBoundingClientRect();
          const b = thumb.getBoundingClientRect();
          return {
            checked:
              sw.getAttribute('aria-checked') === 'true' ||
              sw.getAttribute('data-state') === 'checked',
            inside: b.left >= a.left - 0.5 && b.right <= a.right + 0.5,
            offsetFromStart: b.left - a.left,
            trackWidth: a.width,
            thumbWidth: b.width,
          };
        });
      const beforeToggle = await measureSwitch();
      await otherSwitch.click();
      await page.waitForTimeout(300);
      const afterToggle = await measureSwitch();
      console.log(
        'CARE_MODE_SWITCH_GEOMETRY',
        JSON.stringify({
          dir: arm.dir,
          checked: geometry,
          beforeToggle,
          afterToggle,
        }),
      );
      expect(beforeToggle.checked).not.toBe(afterToggle.checked);
      const checkedGeo = beforeToggle.checked ? beforeToggle : afterToggle;
      const uncheckedGeo = beforeToggle.checked ? afterToggle : beforeToggle;
      expect(checkedGeo.inside).toBe(true);
      expect(uncheckedGeo.inside).toBe(true);
      const travel = checkedGeo.offsetFromStart - uncheckedGeo.offsetFromStart;
      expect(Math.abs(travel)).toBeGreaterThan(10);
      if (arm.dir === 'ltr') {
        expect(travel).toBeGreaterThan(0);
      } else {
        expect(travel).toBeLessThan(0);
      }
      await maybeCapture(
        page,
        `after-settings-${arm.theme}-${arm.language}.png`,
      );
    });
  }

  test('keeps the desktop model trigger fixed while typing in Care Mode @smoke', async ({
    page,
  }, testInfo) => {
    const scenario = createCareModeScenario(false);
    await page.addInitScript(() => {
      window.localStorage.setItem('qwen-code-web-shell-care-mode', 'true');
    });
    await openCareModeSession(page, scenario, testInfo, {
      theme: 'light',
      language: 'en',
    });
    const root = page.locator('[data-web-shell-root][data-web-shell-shadcn]');
    await expect(root).toHaveAttribute('data-web-shell-care-mode', 'true');
    const surface = page.locator('[data-web-shell-composer-surface]');
    const model = surface.locator('[data-web-shell-model-button]');
    await expect(model).toBeVisible();
    const idle = (await model.boundingBox())!;
    await surface.locator('.cm-content[contenteditable="true"]').fill('Draft');
    const send = page.locator('[data-web-shell-composer-submit]');
    await expect(send).toBeVisible();
    expect((await send.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    expect(
      Math.abs((await model.boundingBox())!.x - idle.x),
    ).toBeLessThanOrEqual(0.5);
    expect(
      await surface.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
  });
});
