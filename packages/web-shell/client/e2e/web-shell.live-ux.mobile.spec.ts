/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const TOUCH_TARGET_MIN_PX = 43.5;

async function installLiveScenario(
  page: Page,
  testInfo: TestInfo,
  options: {
    liveEnabled?: boolean;
    withMessages?: boolean;
  } = {},
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
}> {
  const { liveEnabled = true, withMessages = true } = options;
  const scenario = createWebShellDaemonScenario({
    voice: {
      v: 1,
      enabled: true,
      mode: 'tap',
      voiceModel: 'qwen3-asr-flash',
      availableVoiceModels: [
        { id: 'qwen3-asr-flash', transport: 'qwen-asr-chat' },
      ],
    },
    events: withMessages
      ? [
          userTextEvent('Check mobile Live UX', { id: 1 }),
          assistantTextEvent('Ready for Live.', { id: 2 }),
          {
            id: 3,
            v: 1,
            type: 'session_update',
            data: {
              update: {
                sessionUpdate: 'usage_update',
                used: 12_000,
                size: 32_768,
              },
            },
          } as unknown as DaemonEvent,
          turnCompleteEvent('prompt-live-ux', { id: 4 }),
        ]
      : [],
  });
  for (const feature of [
    'workspace_file_upload',
    'workspace_qualified_rest_core',
    'voice_transcribe',
    'workspace_qualified_voice',
    'session_context_usage',
    ...(liveEnabled ? ['realtime_voice_web'] : []),
  ]) {
    if (!scenario.capabilities.features.includes(feature)) {
      scenario.capabilities.features.push(feature);
    }
  }
  scenario.capabilities.workspaces = [
    {
      id: 'primary',
      cwd: scenario.workspaceCwd,
      primary: true,
      trusted: true,
    },
  ];
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.route('**/session/*/context-usage*', async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        usage: {
          modelName: 'qwen-test',
          totalTokens: 12000,
          contextWindowSize: 128000,
          breakdown: {
            systemPrompt: 2000,
            builtinTools: 1000,
            mcpTools: 0,
            memoryFiles: 0,
            skills: 0,
            messages: 9000,
            freeSpace: 116000,
            autocompactBuffer: 10000,
          },
          builtinTools: [],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          showDetails: false,
        },
        formattedText: '12,000 / 128,000 tokens',
      },
    });
  });
  await page.route('**/live/status', async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        available: false,
        state: 'unavailable',
        shortcut: '',
        blocker: liveEnabled ? 'host_missing' : 'provider_config',
        requirements: {
          host: 'missing',
          provider: liveEnabled ? 'ready' : 'unavailable',
        },
      },
    });
  });
  await page.route('**/live/setup', async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        enabled: liveEnabled,
        keyConfigured: liveEnabled,
        keySource: 'route',
        model: 'qwen3.5-omni-plus-realtime',
        shortcut: '',
        nativeHost: false,
        install: { state: 'error', retryable: false },
        live: {
          v: 1,
          available: false,
          state: 'unavailable',
          shortcut: '',
          blocker: liveEnabled ? 'host_missing' : 'provider_config',
          requirements: {
            host: 'missing',
            provider: liveEnabled ? 'ready' : 'unavailable',
          },
        },
      },
    });
  });
  return { scenario, daemon };
}

async function openActiveSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?language=en-US`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

test('S1+S3: mobile + menu puts Open Live Voice above the fold, compacts media into 2 columns, and shows/clears bottom scroll fade @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const { scenario, daemon } = await installLiveScenario(page, testInfo);
  await openActiveSession(page, scenario, daemon);

  await page.getByTestId('composer-add-menu-trigger').tap();
  const liveRow = page.getByTestId('composer-add-menu-live-voice');
  await expect(liveRow).toBeVisible();

  const scrollEl = page.locator('[data-web-shell-mobile-add-menu-scroll]');
  const quickGrid = page.locator('[data-web-shell-mobile-add-menu-quick-grid]');
  await expect(quickGrid).toBeVisible();
  // Wait for Vaul's slide-up drawer transition to settle before measuring geometry.
  await expect
    .poll(async () => {
      const box = await liveRow.boundingBox();
      return box ? Math.round(box.y) : 9999;
    })
    .toBeLessThan(260);

  const layout = await page.evaluate(() => {
    const scroll = document.querySelector<HTMLElement>(
      '[data-web-shell-mobile-add-menu-scroll]',
    )!;
    const live = document.querySelector<HTMLElement>(
      '[data-testid="composer-add-menu-live-voice"]',
    )!;
    const grid = document.querySelector<HTMLElement>(
      '[data-web-shell-mobile-add-menu-quick-grid]',
    )!;
    const scrollRect = scroll.getBoundingClientRect();
    const liveRect = live.getBoundingClientRect();
    const tiles = Array.from(grid.querySelectorAll<HTMLElement>('button')).map(
      (b) => {
        const r = b.getBoundingClientRect();
        return {
          text: (b.textContent ?? '').trim(),
          top: Math.round(r.top),
          left: Math.round(r.left),
          width: r.width,
          height: r.height,
        };
      },
    );
    const allButtons = Array.from(scroll.querySelectorAll('button'));
    return {
      isFirstButton: allButtons[0] === live,
      liveInScrollViewport:
        liveRect.top >= scrollRect.top - 1 &&
        liveRect.bottom <= scrollRect.bottom + 1,
      liveHeight: liveRect.height,
      scrollHeight: scroll.scrollHeight,
      clientHeight: scroll.clientHeight,
      tiles,
      distinctTileRows: new Set(tiles.map((t) => Math.round(t.top / 8))).size,
    };
  });

  expect(layout.isFirstButton).toBe(true);
  expect(layout.liveInScrollViewport).toBe(true);
  expect(layout.liveHeight).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
  expect(layout.tiles.map((t) => t.text)).toEqual([
    'Photos',
    'Take photo',
    'Attach files',
    'Upload to workspace',
  ]);
  expect(layout.distinctTileRows).toBe(2);
  for (const tile of layout.tiles) {
    expect(tile.height).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
  }

  // At 375x667 the drawer should expand past 300px (not collapse to flex-basis 0%)
  // and still overflow vertically, so the bottom fade must be visible until
  // scrolled all the way to the bottom.
  expect(layout.clientHeight).toBeGreaterThan(300);
  expect(layout.scrollHeight).toBeGreaterThan(layout.clientHeight + 2);
  const fade = page.locator('[data-web-shell-mobile-add-menu-scroll-fade]');
  await expect(fade).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('s1-s3-add-menu-375.png'),
  });

  await scrollEl.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event('scroll'));
  });
  await expect(fade).toHaveCount(0);
});

test('S2: mobile composer exposes inline Live button on welcome and wide active sessions while retreating cleanly on narrow/running layouts', async ({
  page,
}, testInfo) => {
  // 1) Welcome / new session at narrow 375px: inline Live trigger is directly visible
  // on the single bottom toolbar row with >=44px touch box and zero wrapping.
  await page.setViewportSize({ width: 375, height: 667 });
  await installLiveScenario(page, testInfo, { withMessages: false });
  await page.goto('/?language=en-US');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  const inlineLive = page.locator('[data-web-shell-live-inline-trigger]');
  await expect(inlineLive).toBeVisible();
  const welcomeBox = (await inlineLive.boundingBox())!;
  expect(welcomeBox.width).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
  expect(welcomeBox.height).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    375,
  );

  // 2) Active session at 390px idle (with voice dictation + context usage):
  // inline Live trigger shows on the same row without wrapping or horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  const active = await installLiveScenario(page, testInfo, {
    withMessages: true,
  });
  await openActiveSession(page, active.scenario, active.daemon);
  await expect(
    page.getByRole('button', { name: 'Start voice dictation' }),
  ).toBeVisible();
  await expect(inlineLive).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('s2-active-390-inline-live.png'),
  });

  for (const width of [390, 375]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 667 });
    await expect(inlineLive).toBeVisible();
    const rowCheck = await page.evaluate(() => {
      const add = document.querySelector<HTMLElement>(
        '[data-testid="composer-add-menu-trigger"]',
      )!;
      const live = document.querySelector<HTMLElement>(
        '[data-web-shell-live-inline-trigger]',
      )!;
      const addRect = add.getBoundingClientRect();
      const liveRect = live.getBoundingClientRect();
      return {
        sameRow: Math.abs(addRect.top - liveRect.top) <= 2,
        liveWidth: liveRect.width,
        liveHeight: liveRect.height,
        scrollWidth: document.documentElement.scrollWidth,
      };
    });
    expect(rowCheck.sameRow).toBe(true);
    expect(rowCheck.liveWidth).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
    expect(rowCheck.liveHeight).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_PX);
    expect(rowCheck.scrollWidth).toBe(width);
  }

  // The shared slot now fits even at 360px.
  await page.setViewportSize({ width: 360, height: 667 });
  await expect(inlineLive).toBeVisible();
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toBeHidden();
  const slot = (await inlineLive.boundingBox())!;
  const input = page.locator(COMPOSER_TEXTAREA);
  await input.fill('Draft');
  await expect(inlineLive).toHaveCount(0);
  await expect(submit).toBeVisible();
  const sendBox = (await submit.boundingBox())!;
  expect(sendBox.x).toBeCloseTo(slot.x, 0);
  expect(sendBox.width).toBe(slot.width);
  expect(sendBox.height).toBe(slot.height);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    360,
  );
  await input.fill('   ');
  await expect(submit).toBeHidden();
  await expect(inlineLive).toBeVisible();
  await input.fill('');
  await page.getByTestId('composer-add-menu-trigger').tap();
  await expect(page.getByTestId('composer-add-menu-live-voice')).toBeVisible();
  await page.keyboard.press('Escape');

  // 4) Running active session with draft at 390px: submitting a turn and typing
  // a follow-up draft mounts Stop + Send together; inline Live trigger retreats
  // cleanly so Stop + Send stay single-row with zero overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(inlineLive).toBeVisible();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('Start a turn');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => active.daemon.promptRequests().length).toBe(1);
  await textarea.fill('Draft while running');
  const stopBtn = page.locator('[data-web-shell-composer-stop]');
  await expect(stopBtn).toBeVisible();
  await expect(inlineLive).toHaveCount(0);
  const runningRowCheck = await page.evaluate(() => {
    const stop = document.querySelector<HTMLElement>(
      '[data-web-shell-composer-stop]',
    )!;
    const send = document.querySelector<HTMLElement>(
      '[data-web-shell-composer-submit]',
    )!;
    const stopRect = stop.getBoundingClientRect();
    const sendRect = send.getBoundingClientRect();
    return {
      stopAndSendSameRow: Math.abs(stopRect.top - sendRect.top) <= 2,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  expect(runningRowCheck.stopAndSendSameRow).toBe(true);
  expect(runningRowCheck.scrollWidth).toBe(390);
});

async function installRecoverablePlay(
  page: Page,
  testInfo: TestInfo,
): Promise<{
  scenario: WebShellDaemonScenario;
  daemon: MockDaemonController;
  continuations: string[];
}> {
  const { scenario, daemon } = await installLiveScenario(page, testInfo);
  await page.route('**/session/*/context', (route) =>
    route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        state: scenario.state,
        recovery: { kind: 'interrupted_prompt', canContinue: true },
      },
    }),
  );
  const continuations: string[] = [];
  await page.route('**/session/*/continue', async (route) => {
    continuations.push(route.request().method());
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.fulfill({
      json: {
        accepted: true,
        interruption: 'interrupted_prompt',
        promptId: 'continue-1',
        lastEventId: 4,
        eventEpoch: 'epoch-1',
      },
    });
  });
  await openActiveSession(page, scenario, daemon);
  return { scenario, daemon, continuations };
}

const cancelRequests = (daemon: MockDaemonController) =>
  daemon.requests.filter((request) => request.path.endsWith('/cancel'));

test('Play resumes an interrupted turn without sending a draft and keeps focus through held Enter @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, continuations } = await installRecoverablePlay(
    page,
    testInfo,
  );
  const play = page.locator('[data-web-shell-composer-continue]');
  const input = page.locator(COMPOSER_TEXTAREA);
  await expect(play).toHaveAccessibleName('Continue execution');
  await expect(
    page.locator('[data-web-shell-live-inline-trigger]'),
  ).toHaveCount(0);
  await input.fill('New instructions');
  await expect(play).toBeHidden();
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toBeEnabled();
  await input.fill('');
  await expect(submit).toBeHidden();
  await play.focus();
  await page.keyboard.down('Enter');
  await expect(submit).toHaveAccessibleName('Stop');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
  await expect(submit).toBeFocused();
  expect(continuations).toEqual(['POST']);
  expect(cancelRequests(daemon)).toHaveLength(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.keyboard.press('Enter');
  await expect.poll(() => cancelRequests(daemon).length).toBe(1);
  expect(continuations).toEqual(['POST']);
});

test('the trailing click of a double-click on Play does not cancel @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, continuations } = await installRecoverablePlay(
    page,
    testInfo,
  );
  const play = page.locator('[data-web-shell-composer-continue]');
  await expect(play).toBeVisible();
  const box = (await play.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.click(x, y);
  const submit = page.locator('[data-web-shell-composer-submit]');
  await expect(submit).toHaveAccessibleName('Stop');
  await page.mouse.move(x, y);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await page.waitForTimeout(100);
  expect(continuations).toEqual(['POST']);
  expect(cancelRequests(daemon)).toHaveLength(0);
  await page.mouse.move(x, y);
  await page.mouse.down({ clickCount: 3 });
  await page.mouse.up({ clickCount: 3 });
  await expect.poll(() => cancelRequests(daemon).length).toBe(1);
  expect(continuations).toEqual(['POST']);
});

test('rapid double-tap on Play does not cancel the resumed turn @smoke', async ({
  page,
}, testInfo) => {
  const { daemon, continuations } = await installRecoverablePlay(
    page,
    testInfo,
  );
  const play = page.locator('[data-web-shell-composer-continue]');
  await expect(play).toBeVisible();
  const box = (await play.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await play.tap();
  const submit = page.locator('[data-web-shell-composer-submit]');
  await page.waitForFunction(
    () =>
      document
        .querySelector('[data-web-shell-composer-submit]')
        ?.getAttribute('aria-label') === 'Stop',
    undefined,
    { polling: 10 },
  );
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(100);
  expect(continuations).toEqual(['POST']);
  expect(cancelRequests(daemon)).toHaveLength(0);
  await submit.tap();
  await expect.poll(() => cancelRequests(daemon).length).toBe(1);
  expect(continuations).toEqual(['POST']);
});

test('S4: phone navigation sheet promotes Live before Event Inbox only when Live is enabled', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });

  // Enabled arm: Live moves into the first group before Event Inbox and Channels.
  await installLiveScenario(page, testInfo, { liveEnabled: true });
  await page.goto('/?language=en-US');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();

  const sheet = page.locator('[data-web-shell-sidebar-more]');
  await expect(sheet).toBeVisible();
  const enabledLabels = await sheet
    .locator('nav button')
    .evaluateAll((buttons) =>
      buttons.map((b) => b.getAttribute('aria-label') ?? ''),
    );
  expect(enabledLabels.indexOf('Live')).toBeGreaterThan(-1);
  expect(enabledLabels.indexOf('Live monitor')).toBe(-1);
  expect(enabledLabels.indexOf('Live')).toBeLessThan(
    enabledLabels.indexOf('Event Inbox'),
  );
  expect(enabledLabels.indexOf('Live')).toBeLessThan(
    enabledLabels.indexOf('Channels'),
  );

  // Disabled arm: Live remains in the tools section below Channels.
  await installLiveScenario(page, testInfo, { liveEnabled: false });
  await page.goto('/?language=en-US');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await page.locator('[data-web-shell-navigation-trigger]').tap();
  await expect(sheet).toBeVisible();
  const disabledLabels = await sheet
    .locator('nav button')
    .evaluateAll((buttons) =>
      buttons.map((b) => b.getAttribute('aria-label') ?? ''),
    );
  expect(disabledLabels.indexOf('Live monitor')).toBe(-1);
  expect(disabledLabels.indexOf('Live')).toBeGreaterThan(
    disabledLabels.indexOf('Channels'),
  );
});
