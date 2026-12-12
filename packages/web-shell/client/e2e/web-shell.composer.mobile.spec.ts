/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mobile composer backend (#5958). Runs under the `mobile-chromium` (Pixel 7)
// and `mobile-webkit` (iPhone 13) projects — both emulate touch, coarse
// pointer, and no hover — where the composer must render the plain-textarea
// backend instead of CodeMirror.

import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  permissionRequestEvent,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';
import {
  emptyMobileComposerLayout,
  expectEmptyMobileComposerAnchored,
  expectEmptyMobileWelcomeChromeVisible,
  gotoEmptyMobileWelcomeHarness,
} from './utils/emptyMobileComposer';
import { createGitWorkspaceScenario } from './utils/gitScenario';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const SIDEBAR_WIDTH_STORAGE_KEY = 'qwen-code-web-shell-sidebar-width';
const TEST_KEYBOARD_TOP = 437.5;

async function installTestSoftwareKeyboard(page: Page): Promise<void> {
  await page.addInitScript((keyboardTop) => {
    let open = false;
    const listeners = new Map<string, Set<EventListener>>();
    const emit = (type: string) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(new Event(type));
      }
    };
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get height() {
          return open ? keyboardTop : window.innerHeight;
        },
        get width() {
          return window.innerWidth;
        },
        get offsetTop() {
          return 0;
        },
        get offsetLeft() {
          return 0;
        },
        get pageTop() {
          return 0;
        },
        get pageLeft() {
          return 0;
        },
        get scale() {
          return 1;
        },
        addEventListener(type: string, listener: EventListener) {
          const entries = listeners.get(type) ?? new Set<EventListener>();
          entries.add(listener);
          listeners.set(type, entries);
        },
        removeEventListener(type: string, listener: EventListener) {
          listeners.get(type)?.delete(listener);
        },
      },
    });

    const setKeyboard = (nextOpen: boolean) => {
      if (open === nextOpen) return;
      open = nextOpen;
      document.querySelector('[data-test-software-keyboard]')?.remove();
      if (open) {
        // Opaque band standing in for the software keyboard. Its `top` is the
        // visible-viewport bottom edge and it intercepts every pointer that
        // still lands under it (#17859), so a composer that has not been
        // lifted onto the inset is genuinely unreachable in these tests.
        const keyboard = document.createElement('div');
        keyboard.dataset.testSoftwareKeyboard = '';
        Object.assign(keyboard.style, {
          position: 'fixed',
          top: `${keyboardTop}px`,
          right: '0',
          bottom: '0',
          left: '0',
          zIndex: '10000',
          background: '#25272a',
          pointerEvents: 'auto',
        });
        document.body.append(keyboard);
      }
      emit('resize');
    };
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard = setKeyboard;
    // Same state change without the `visualViewport` resize. A shell that only
    // hears window resize must still recompute, and this is the only way to
    // tell that listener apart from the viewport one.
    (
      window as typeof window & {
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboardSilently = (nextOpen: boolean) => {
      if (open === nextOpen) return;
      open = nextOpen;
      document.querySelector('[data-test-software-keyboard]')?.remove();
    };
    document.addEventListener(
      'focusout',
      (event) => {
        if (
          event.target instanceof HTMLTextAreaElement &&
          event.target.matches('[data-web-shell-composer-editor]')
        ) {
          setKeyboard(false);
        }
      },
      true,
    );
  }, TEST_KEYBOARD_TOP);
}

async function setTestSoftwareKeyboard(
  page: Page,
  visible: boolean,
): Promise<void> {
  await page.evaluate((nextVisible) => {
    (
      window as typeof window & {
        __setTestSoftwareKeyboard: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboard(nextVisible);
  }, visible);
}

async function expectUncoveredStableSend(
  page: Page,
  testInfo: TestInfo,
  label: string,
) {
  const send = page.locator('[data-web-shell-composer-submit]');
  const box = await send.boundingBox();
  expect(box).not.toBeNull();
  const screenshotPath = testInfo.outputPath(`${label}-before-tap.png`);
  await page.screenshot({ path: screenshotPath });
  await testInfo.attach(`${label}-before-tap`, {
    path: screenshotPath,
    contentType: 'image/png',
  });
  expect(box!.y + box!.height).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const center = { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
  expect(
    await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const target = document.querySelector('[data-web-shell-composer-submit]');
      return hit instanceof Node && target?.contains(hit);
    }, center),
  ).toBe(true);
  await page.touchscreen.tap(center.x, center.y);
}

async function measureWelcomeLayout(page: Page) {
  return page.getByTestId('chat-pane-container').evaluate((pane) => {
    const measure = (selector: string) => {
      const element = pane.querySelector(selector);
      return element ? element.getBoundingClientRect() : null;
    };
    const paneRect = pane.getBoundingClientRect();
    const header = measure('[data-e2e-mobile-welcome-header]');
    const welcomeFooter = measure('[data-e2e-mobile-welcome-footer]');
    const composer = measure('[data-web-shell-composer-surface]');
    const send = measure('[data-web-shell-composer-submit]');
    if (!header || !welcomeFooter || !composer || !send) {
      throw new Error('Expected the mobile welcome chrome to render.');
    }
    return {
      paneTop: paneRect.top,
      paneBottom: paneRect.bottom,
      headerTop: header.top,
      headerBottom: header.bottom,
      welcomeFooterTop: welcomeFooter.top,
      composerTop: composer.top,
      composerBottom: composer.bottom,
      sendBottom: send.bottom,
    };
  });
}

test('simple mobile composer grows and submits Chinese multiline input @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer-variant="simple"]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const content = composer.locator('[data-web-shell-composer-content]');
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(textarea).toBeVisible();
  await expect(composer.locator('.cm-editor')).toHaveCount(0);
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  await expect(
    composer.getByRole('button', {
      name: 'Start voice dictation',
      exact: true,
    }),
  ).toHaveCount(0);
  const restingHeight = (await content.boundingBox())!.height;
  expect(restingHeight).toBeLessThanOrEqual(72);
  await textarea.fill('第一行');
  await textarea.press('Enter');
  await page.keyboard.insertText('第二行');
  await expect(textarea).toHaveValue('第一行\n第二行');
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect
    .poll(async () => (await content.boundingBox())!.height)
    .toBeGreaterThan(restingHeight);
  await send.tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    '第一行\n第二行',
  );
  await expect(textarea).toHaveValue('');
});

test('simple mobile add drawer keeps advanced controls in advanced mode @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push(
    'workspace_file_upload',
    'workspace_qualified_rest_core',
  );
  scenario.capabilities.workspaces = [
    { id: 'primary', cwd: scenario.workspaceCwd, primary: true, trusted: true },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  await expect(composer.locator('[data-web-shell-model-button]')).toHaveCount(
    0,
  );
  await composer.getByTestId('composer-add-menu-trigger').tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(drawer).toBeVisible();
  await expect(drawer.locator('[data-web-shell-model-button]')).toHaveCount(0);
  await expect(drawer.locator('[data-web-shell-mode-button]')).toHaveCount(0);
  expect(
    await drawer.getByRole('button').evaluateAll((buttons) =>
      buttons
        .filter((button) => button.textContent?.trim())
        .map(
          (button) =>
            button.getAttribute('aria-label') ?? button.textContent?.trim(),
        )
        .filter(Boolean),
    ),
  ).toEqual([
    'Photos',
    'Take photo',
    'Attach files',
    'Upload to workspace',
    'Reference file',
    'Extensions',
    'MCP',
    'Skills',
  ]);
  await expect(
    drawer
      .getByTestId('composer-add-menu-reference-file')
      .getByText('Reference file', { exact: true }),
  ).toBeVisible();
  await drawer.getByRole('button', { name: /^close$/i }).tap();
  await composer.locator('[data-web-shell-composer-expand]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  const model = composer.locator('[data-web-shell-model-button]');
  await expect(model).toBeVisible();
  await expect(composer.locator('[data-web-shell-mode-button]')).toBeVisible();
  await model.tap();
  const picker = page.locator('[data-web-shell-model-sheet]');
  await expect(picker).toBeVisible();
  await expect
    .poll(() =>
      picker.evaluate((element) => element.contains(document.activeElement)),
    )
    .toBe(true);
  await expect(picker.locator('input[type="search"]')).not.toBeFocused();
  const modelLabel = picker
    .locator('[data-model-id] [class*="dropdownItemLabel"]')
    .first();
  await expect(modelLabel).toHaveCSS('white-space', 'normal');
  const labelWidth = await modelLabel.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(labelWidth.scroll).toBeLessThanOrEqual(labelWidth.client + 1);
  await picker
    .getByRole('button', { name: 'Qwen Test Alt', exact: true })
    .tap();
  await expect.poll(() => daemon.modelRequests().length).toBe(1);
  await expect(picker).toBeVisible();
  await picker.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(picker).toBeHidden();
  await expect(model).toBeFocused();
  await composer.getByTestId('composer-add-menu-trigger').tap();
  await expect(drawer).toBeVisible();
  const rows = drawer.locator('[data-vaul-no-drag] button');
  const layout = await rows.evaluateAll((buttons) =>
    buttons.map((button) => ({
      minHeight: getComputedStyle(button).minHeight,
      hasIcon: Boolean(
        button.querySelector(':scope > span[aria-hidden="true"]'),
      ),
    })),
  );
  expect(layout.length).toBeGreaterThan(8);
  expect(layout.every((row) => row.minHeight === '52px' && row.hasIcon)).toBe(
    true,
  );
});

test('keeps the unavailable-model authorize action reachable inside the mobile sheet @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const params = new URLSearchParams({
    sessionId: scenario.sessionId,
    theme: 'dark',
    sidebar: 'false',
    unavailableModels: '1',
    unavailableMount: '1',
  });
  await page.goto(`/e2e/settings-harness.html?${params}`);
  await completeReplay(page, daemon, scenario.sessionId);
  await page.locator('[data-web-shell-model-button]').tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  const modelSection = sheet.locator('[data-web-shell-model-submenu-trigger]');
  if (await modelSection.count()) await modelSection.tap();
  const disabled = sheet.locator(
    '[data-web-shell-unavailable-model][data-model-id="qwen-max"]',
  );
  await expect(disabled).toBeVisible();
  await expect(disabled).toBeInViewport({ ratio: 1 });
  await disabled.tap({ force: true });
  const hint = page.locator('[data-web-shell-unavailable-model-tooltip]');
  const authorize = hint.getByRole('button', { name: 'Authorize' });
  await expect(authorize).toBeVisible();
  await hint.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => undefined)),
    );
  });
  const box = (await authorize.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  await page.screenshot({
    path: testInfo.outputPath('unavailable-authorize-mobile.png'),
  });
  await authorize.evaluate((button) => {
    button.addEventListener('click', () => {
      document.documentElement.dataset.authorizeClicked = 'true';
    });
  });
  await authorize.tap();
  await expect(page.locator('html')).toHaveAttribute(
    'data-authorize-clicked',
    'true',
  );
  await expect(sheet).toBeVisible();
});

test('model sheet rows and search field stay touch-sized, including on a tablet @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  scenario.capabilities.features.push('workspace_model_reload');
  scenario.state.configOptions = [
    {
      id: 'reasoning_effort',
      name: 'Reasoning effort',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'none', name: 'Thinking off' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
      _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
    },
  ];
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.locator('[data-web-shell-model-button]').tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();

  const heightsOf = (locator: ReturnType<typeof page.locator>) =>
    locator.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height),
    );

  const effortRows = sheet.locator('[data-web-shell-effort]');
  await expect(effortRows.first()).toBeVisible();
  const effortHeights = await heightsOf(effortRows);
  expect(effortHeights.length).toBeGreaterThan(0);
  for (const height of effortHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  // The Thinking row is a plain div; the switch inside it is the control, so
  // its own hit rect has to reach 44px. Tap 11px above the track — outside the
  // primitive's 8px pad, inside the sheet's 13px one — and require a toggle.
  // The drawer slides up from below the fold. Coordinate-based taps must wait
  // for it to arrive, or they land on whatever scrolled past that point.
  await expect
    .poll(async () => {
      const first = (await sheet.boundingBox())!.y;
      await page.waitForTimeout(120);
      return (await sheet.boundingBox())!.y === first;
    })
    .toBe(true);

  const thinking = sheet.locator('[data-web-shell-thinking-toggle]');
  await expect(thinking).toBeVisible();
  // The reasoning controls arrive asynchronously and the switch is disabled
  // until they do. Anchor on the fixture's settled value (high) rather than
  // on whatever the switch happens to read mid-hydration.
  await expect(sheet.locator('[data-web-shell-effort="high"]')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(thinking).toBeEnabled();
  await expect(thinking).toHaveAttribute('data-state', 'checked');
  const pad = await thinking.evaluate((node) =>
    parseFloat(getComputedStyle(node, '::after').insetBlockStart),
  );
  const track = (await thinking.boundingBox())!;
  // The hit rect, not the pad constant: a smaller switch track must not
  // shrink the target below 44px while the pad still reads 13.
  expect(track.height + 2 * Math.abs(pad)).toBeGreaterThanOrEqual(44);
  const thinkingRow = sheet.locator('[data-web-shell-thinking-row]');
  expect((await thinkingRow.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const hit = await page.evaluate(
    ([x, y]) => {
      const el = document.elementFromPoint(x as number, y as number);
      return el?.closest('[data-web-shell-thinking-toggle]')
        ? 'switch'
        : (el?.outerHTML.slice(0, 160) ?? 'none');
    },
    [track.x + track.width / 2, track.y - 11],
  );
  expect(hit).toBe('switch');
  await page.touchscreen.tap(track.x + track.width / 2, track.y - 11);
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  // The toggle's own payload, not an effort row's: turning Thinking off sends
  // 'none'. An effort row would have sent 'low' or 'high'.
  expect(daemon.configOptionRequests()[0]!.body).toEqual({
    configId: 'reasoning_effort',
    value: 'none',
    persistIfUnset: true,
  });

  const done = sheet.locator('[data-web-shell-model-sheet-done]');
  await expect(done).toBeVisible();
  const doneBox = (await done.boundingBox())!;
  expect(doneBox.height).toBeGreaterThanOrEqual(44);

  const section = sheet.locator('[data-web-shell-model-submenu-trigger]');
  // The section row carries its own taller floor; the row rule must not
  // shrink it.
  expect((await section.boundingBox())!.height).toBeGreaterThanOrEqual(48);
  await section.tap();
  const rows = sheet.locator('[data-model-id]');
  await expect(rows.first()).toBeVisible();
  const rowHeights = await heightsOf(rows);
  expect(rowHeights.length).toBeGreaterThan(0);
  for (const height of rowHeights) {
    expect(height).toBeGreaterThanOrEqual(44);
  }

  const search = sheet.locator('input[type="search"]');
  await expect(search).toBeVisible();
  // Measured at the phone width too: a later 'md:h-11' would keep the tablet
  // assertion green while putting the phone back at 32px.
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  const refresh = sheet.getByRole('button', {
    name: 'Refresh models',
    exact: true,
  });
  await expect(refresh).toBeVisible();
  const refreshBox = (await refresh.boundingBox())!;
  expect(refreshBox.width).toBeGreaterThanOrEqual(44);
  expect(refreshBox.height).toBeGreaterThanOrEqual(44);

  // A landscape tablet still matches the coarse-pointer half of the sheet
  // query, but now also matches the Input's md: breakpoint.
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(search).toBeVisible();
  const fontSize = await search.evaluate((node) =>
    parseFloat(getComputedStyle(node).fontSize),
  );
  expect(fontSize).toBeGreaterThanOrEqual(16);
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test('simple mobile composer switches directly to advanced mode without losing its draft or attachments @smoke', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => new Promise(() => undefined),
      },
    });
  });
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['voice_transcribe', 'workspace_voice'],
    },
    voice: { enabled: true },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const microphone = composer.getByRole('button', {
    name: 'Start voice dictation',
    exact: true,
  });
  const modeButton = composer.locator(
    '[data-web-shell-composer-expand], [data-web-shell-composer-collapse]',
  );
  const send = composer.locator('[data-web-shell-composer-submit]');
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');
  await expect(microphone).toBeVisible();
  await expect(send).toBeHidden();
  const modeBox = (await modeButton.boundingBox())!;
  const micBox = (await microphone.boundingBox())!;
  expect(modeBox.x + modeBox.width).toBeLessThanOrEqual(micBox.x);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAccessibleName('Start voice dictation');

  await modeButton.tap();
  await expect(modeButton).toHaveAccessibleName('Switch to simple mode');
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await expect(microphone).toBeVisible();
  await expect(send).toBeVisible();
  await expect(send).toBeDisabled();
  const advancedModeBox = (await modeButton.boundingBox())!;
  const advancedMicBox = (await microphone.boundingBox())!;
  const advancedSendBox = (await send.boundingBox())!;
  expect(advancedModeBox.x + advancedModeBox.width).toBeLessThanOrEqual(
    advancedMicBox.x,
  );
  expect(advancedMicBox.x + advancedMicBox.width).toBeLessThanOrEqual(
    advancedSendBox.x,
  );
  expect(
    advancedSendBox.x - advancedMicBox.x - advancedMicBox.width,
  ).toBeLessThanOrEqual(12);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await modeButton.tap();
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');

  await textarea.fill('保留中文草稿和附件');
  await expect(microphone).toBeHidden();
  await expect(send).toBeVisible();
  const typedModeBox = (await modeButton.boundingBox())!;
  const sendBox = (await send.boundingBox())!;
  expect(typedModeBox.x + typedModeBox.width).toBeLessThanOrEqual(sendBox.x);
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await composer
    .locator('input[type="file"]')
    .last()
    .setInputFiles({
      name: 'retained-note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('retained attachment'),
    });
  const attachments = composer.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toBeVisible();
  const textareaNode = (await textarea.elementHandle())!;
  const attachmentText = await attachments.textContent();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );

  await modeButton.tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await expect(
    composer.locator('[data-web-shell-mobile-editing-actions]'),
  ).toBeVisible();
  await expect(composer.locator('[data-web-shell-model-button]')).toBeVisible();
  await expect(modeButton).toHaveAccessibleName('Switch to simple mode');
  await expect(microphone).toBeVisible();
  await expect(send).toBeVisible();
  await expect(
    modeButton.locator('..').locator('button:visible').last(),
  ).toHaveAttribute('data-web-shell-composer-submit');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[data-web-shell-expanded-editor]')).toHaveCount(0);
  await expect(textarea).toHaveValue('保留中文草稿和附件');
  expect(
    await textareaNode.evaluate(
      (node) =>
        node ===
        document.querySelector('textarea[data-web-shell-composer-editor]'),
    ),
  ).toBe(true);
  expect(await attachments.textContent()).toBe(attachmentText);

  await modeButton.tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );
  await expect(
    composer.locator('[data-web-shell-mobile-editing-actions]'),
  ).toHaveCount(0);
  await expect(textarea).toHaveValue('保留中文草稿和附件');
  await expect(modeButton).toHaveAccessibleName('Switch to advanced mode');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(
    await textareaNode.evaluate(
      (node) =>
        node ===
        document.querySelector('textarea[data-web-shell-composer-editor]'),
    ),
  ).toBe(true);
  expect(await attachments.textContent()).toBe(attachmentText);

  await composer
    .getByRole('button', { name: 'Remove retained-note.txt', exact: true })
    .tap();
  await expect(attachments).toHaveCount(0);
  await composer.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    '保留中文草稿和附件',
  );
  await expect(textarea).toHaveValue('');
  await expect(attachments).toHaveCount(0);
});

test('switching to simple mode exits Shell before sending the retained draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  const shellRequests: string[] = [];
  await page.route(/\/shell\/?(?:\?|$)/, async (route) => {
    shellRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        exitCode: 0,
        output: 'Fixture only',
        aborted: false,
      }),
    });
  });
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&sessionId=${scenario.sessionId}`,
  );
  await completeReplay(page, daemon, scenario.sessionId);
  const composer = page.locator('[data-web-shell-composer]');
  const textarea = composer.locator(COMPOSER_TEXTAREA);
  const shellPrefix = textarea.locator('..').getByText('!', { exact: true });
  await expect(textarea).toBeVisible();
  const original = await textarea.elementHandle();
  const placeholder = await textarea.getAttribute('placeholder');
  const draft = '保留普通聊天草稿';
  await textarea.fill(draft);
  await composer.locator('[data-web-shell-composer-expand]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'default',
  );
  await composer.getByTestId('composer-add-menu-trigger').tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await drawer.getByRole('button', { name: 'Shell mode', exact: true }).tap();
  await expect(drawer).toBeHidden();
  await expect(textarea).toHaveAttribute(
    'placeholder',
    'Enter terminal command',
  );
  await expect(shellPrefix).toBeVisible();
  await composer.locator('[data-web-shell-composer-collapse]').tap();
  await expect(composer).toHaveAttribute(
    'data-web-shell-composer-variant',
    'simple',
  );
  await expect(textarea).toHaveValue(draft);
  expect(
    await textarea.evaluate((node, before) => node === before, original),
  ).toBe(true);
  expect.soft(await textarea.getAttribute('placeholder')).toBe(placeholder);
  expect.soft(await shellPrefix.count()).toBe(0);
  await composer.locator('[data-web-shell-composer-submit]').tap();
  await expect
    .poll(() => daemon.promptRequests().length + shellRequests.length)
    .toBe(1);
  expect(shellRequests).toEqual([]);
  expect(daemon.promptRequests()).toHaveLength(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    draft,
  );
  await expect(textarea).toHaveValue('');
});

test('renders the textarea backend instead of CodeMirror on touch devices', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  await expect(page.locator(COMPOSER_TEXTAREA)).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
});

test('anchors the empty mobile composer with the textarea backend', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);

  await gotoEmptyMobileWelcomeHarness(page);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(textarea).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expectEmptyMobileWelcomeChromeVisible(page);

  const layout = await emptyMobileComposerLayout(page);
  expectEmptyMobileComposerAnchored(layout);

  // The bottom-anchored compact layout above is gated on the visual viewport
  // actually being occluded. With no keyboard open the group must stay
  // vertically centred, so this pins the `inset > 0` half of the toggle:
  // forcing the attribute on would bottom-anchor a phone that has no keyboard.
  const unoccluded = await page
    .getByTestId('chat-pane-container')
    .evaluate((chatPane) => {
      const root = document.querySelector('[data-web-shell-root]');
      const pane = chatPane.getBoundingClientRect();
      const header = chatPane
        .querySelector('[data-e2e-mobile-welcome-header]')!
        .getBoundingClientRect();
      const composer = chatPane
        .querySelector('[data-web-shell-composer-surface]')!
        .getBoundingClientRect();
      return {
        occluded: root?.hasAttribute('data-visual-viewport-occluded') ?? null,
        inset: root
          ? getComputedStyle(root).getPropertyValue(
              '--web-shell-visual-viewport-inset-bottom',
            )
          : null,
        paneTop: pane.top,
        paneBottom: pane.bottom,
        headerTop: header.top,
        headerBottom: header.bottom,
        composerTop: composer.top,
        composerBottom: composer.bottom,
        footerBottom:
          chatPane
            .querySelector('[data-e2e-mobile-welcome-footer]')
            ?.getBoundingClientRect().bottom ?? null,
      };
    });
  expect(unoccluded.occluded).toBe(false);
  expect(unoccluded.inset).toBe('0px');
  const paneCentre = (unoccluded.paneTop + unoccluded.paneBottom) / 2;
  const groupCentre =
    (unoccluded.headerTop +
      (unoccluded.footerBottom ?? unoccluded.headerBottom)) /
    2;
  expect(Math.abs(groupCentre - paneCentre)).toBeLessThan(20);

  await textarea.tap();
  await textarea.fill('Composer remains interactive on touch devices');
  await expect(textarea).toHaveValue(
    'Composer remains interactive on touch devices',
  );
});

test('recomputes the inset from a window resize the visual viewport never emits', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page);

  const inset = () =>
    page.evaluate(() =>
      getComputedStyle(
        document.querySelector('[data-web-shell-root]') as HTMLElement,
      )
        .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
        .trim(),
    );

  await setTestSoftwareKeyboard(page, true);
  await expect.poll(inset).not.toBe('0px');
  const occludedInset = await inset();
  expect(Number.parseFloat(occludedInset)).toBeGreaterThan(0);

  // The keyboard state changes and the viewport stays silent; only the window
  // resize below can deliver the new geometry to the shell.
  await page.evaluate(() => {
    (
      window as typeof window & {
        __setTestSoftwareKeyboardSilently: (visible: boolean) => void;
      }
    ).__setTestSoftwareKeyboardSilently(false);
    window.dispatchEvent(new Event('resize'));
  });

  await expect.poll(inset).toBe('0px');
});

test('submits welcome and follow-up prompts on the first tap above a software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await page.goto('/?language=en');
  const installTapGeometry = () =>
    page.evaluate(() => {
      type TapEvent = {
        type: string;
        target: string;
        active: string;
        top: number | null;
        viewportHeight: number;
      };
      const events: TapEvent[] = [];
      (
        window as typeof window & { __sendTapGeometry: TapEvent[] }
      ).__sendTapGeometry = events;
      for (const type of [
        'pointerdown',
        'mousedown',
        'pointerup',
        'mouseup',
        'click',
        'focusout',
        'focusin',
      ]) {
        document.addEventListener(
          type,
          (event) => {
            if (!(event.target instanceof Element)) return;
            const send = event.target.closest(
              '[data-web-shell-composer-submit]',
            );
            const editor = event.target.closest(
              '[data-web-shell-composer-editor]',
            );
            if (!send && !editor) return;
            const currentSend = document.querySelector(
              '[data-web-shell-composer-submit]',
            );
            events.push({
              type,
              target: send ? 'send' : 'editor',
              active: document.activeElement?.tagName ?? 'none',
              top: currentSend?.getBoundingClientRect().top ?? null,
              viewportHeight: window.visualViewport?.height ?? -1,
            });
          },
          true,
        );
      }
    });
  const takeTapGeometry = () =>
    page.evaluate(() => {
      const state = window as typeof window & {
        __sendTapGeometry: Array<{
          type: string;
          target: string;
          active: string;
          top: number | null;
          viewportHeight: number;
        }>;
      };
      return state.__sendTapGeometry.splice(0);
    });

  await installTapGeometry();
  const welcome = page.locator(COMPOSER_TEXTAREA);
  await welcome.tap();
  await welcome.fill('hi');
  await expect(welcome).toBeFocused();
  await setTestSoftwareKeyboard(page, true);
  await expectUncoveredStableSend(page, testInfo, 'welcome');
  const welcomeEvents = await takeTapGeometry();
  await testInfo.attach('welcome-tap-events', {
    body: JSON.stringify(welcomeEvents, null, 2),
    contentType: 'application/json',
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain('hi');
  const welcomeSendEvents = welcomeEvents.filter(
    ({ target, type }) =>
      target === 'send' && (type === 'pointerdown' || type === 'click'),
  );
  expect(welcomeSendEvents.map(({ type }) => type)).toEqual([
    'pointerdown',
    'click',
  ]);
  expect(welcomeSendEvents[0]?.top).toBe(welcomeSendEvents[1]?.top);

  await expect(page).toHaveURL(new RegExp(`/session/${scenario.sessionId}`));
  await expect(page.locator(COMPOSER_TEXTAREA)).not.toBeFocused();
  await expect(page.locator('[data-test-software-keyboard]')).toHaveCount(0);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(
    page.locator('[data-web-shell-composer-submit]'),
  ).toHaveAttribute('aria-label', 'Stop');
  await daemon.sendEvent(
    assistantTextEvent('Done.', { id: 100, sessionId: scenario.sessionId }),
  );
  await daemon.sendEvent(
    turnCompleteEvent('prompt-e2e', {
      id: 101,
      sessionId: scenario.sessionId,
    }),
  );
  await expect(
    page.locator('[data-web-shell-composer-submit]'),
  ).toHaveAttribute('aria-label', 'Send message');
  await installTapGeometry();
  const followUp = page.locator(COMPOSER_TEXTAREA);
  await expect(followUp).toBeVisible();
  await followUp.tap();
  await followUp.fill('follow up');
  await setTestSoftwareKeyboard(page, true);
  await expectUncoveredStableSend(page, testInfo, 'follow-up');
  const followUpEvents = await takeTapGeometry();
  await testInfo.attach('follow-up-tap-events', {
    body: JSON.stringify(followUpEvents, null, 2),
    contentType: 'application/json',
  });
  await expect.poll(() => daemon.promptRequests().length).toBe(2);
  expect(JSON.stringify(daemon.promptRequests()[1]?.body)).toContain(
    'follow up',
  );
  const followUpSendEvents = followUpEvents.filter(
    ({ target, type }) =>
      target === 'send' && (type === 'pointerdown' || type === 'click'),
  );
  expect(followUpSendEvents.map(({ type }) => type)).toEqual([
    'pointerdown',
    'click',
  ]);
  expect(followUpSendEvents[0]?.top).toBe(followUpSendEvents[1]?.top);
  await expect(followUp).not.toBeFocused();
  await expect(page.locator('[data-test-software-keyboard]')).toHaveCount(0);
});

test('keeps the custom-footer mobile welcome group inside the pane above a software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page, { customFooter: true });
  await expectEmptyMobileWelcomeChromeVisible(page);

  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await textarea.fill('custom footer welcome');
  await expect(textarea).toBeFocused();
  await setTestSoftwareKeyboard(page, true);

  const viewportHeight = page.viewportSize()!.height;
  const expectedInset = `${viewportHeight - TEST_KEYBOARD_TOP}px`;
  await expect
    .poll(() =>
      page
        .locator('[data-web-shell-root]')
        .evaluate((element) =>
          getComputedStyle(element)
            .getPropertyValue('--web-shell-visual-viewport-inset-bottom')
            .trim(),
        ),
    )
    .toBe(expectedInset);

  const layout = await measureWelcomeLayout(page);

  const screenshotPath = testInfo.outputPath(
    'custom-footer-welcome-keyboard-open.png',
  );
  await page.screenshot({ path: screenshotPath });
  await testInfo.attach('custom-footer-welcome-keyboard-open', {
    path: screenshotPath,
    contentType: 'image/png',
  });
  await testInfo.attach('custom-footer-welcome-layout', {
    body: JSON.stringify(layout, null, 2),
    contentType: 'application/json',
  });

  // The inset is reserved by the pane padding, so the whole shrink-to-content
  // welcome group must stay inside the pane instead of being displaced above
  // its `overflow: hidden` box by the inset a second time.
  expect(layout.headerTop).toBeGreaterThanOrEqual(layout.paneTop);
  expect(layout.headerBottom).toBeLessThanOrEqual(layout.welcomeFooterTop);
  expect(layout.welcomeFooterTop).toBeLessThanOrEqual(layout.composerTop);
  expect(layout.composerBottom).toBeLessThanOrEqual(layout.paneBottom);
  expect(layout.composerBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  expect(layout.sendBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);

  await expectUncoveredStableSend(page, testInfo, 'custom-footer-welcome');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'custom footer welcome',
  );
});

test('keeps Send above the keyboard when the welcome footer outgrows the reduced pane @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoEmptyMobileWelcomeHarness(page, { customFooter: true });
  await expectEmptyMobileWelcomeChromeVisible(page);

  // Grow the host welcome footer until header + footer + composer no longer
  // fit the inset-reduced pane. A centred group would then overflow both ways
  // and leave Send under the keyboard; anchoring it to the bottom of the
  // padded content box sends the overflow upward instead.
  await page
    .locator('[data-e2e-mobile-welcome-footer]:visible')
    .evaluate((element) => {
      (element as HTMLElement).style.minHeight = '360px';
    });

  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await textarea.fill('tall welcome footer');
  await expect(textarea).toBeFocused();
  await setTestSoftwareKeyboard(page, true);

  const layout = await measureWelcomeLayout(page);
  await testInfo.attach('tall-welcome-footer-layout', {
    body: JSON.stringify(layout, null, 2),
    contentType: 'application/json',
  });

  // The group demonstrably overflowed the content box (its top starts above
  // the pane), yet the composer stays on the reserved inset instead of
  // following the overflow below the keyboard.
  expect(layout.headerTop).toBeLessThan(layout.paneTop);
  expect(layout.composerBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  expect(layout.sendBottom).toBeLessThanOrEqual(TEST_KEYBOARD_TOP);

  await expectUncoveredStableSend(page, testInfo, 'tall-welcome-footer');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'tall welcome footer',
  );
});

test('keeps voice controls reachable on an extra-narrow touch viewport @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 240, height: 700 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => new Promise(() => undefined),
      },
    });
  });
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['voice_transcribe', 'workspace_voice'],
    },
    voice: { enabled: true },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const model = page.locator('[data-web-shell-model-button]');
  const add = page.getByRole('button', { name: 'Add to message' });
  const voice = page.getByRole('button', { name: 'Start voice dictation' });
  const send = page.locator('[data-web-shell-composer-submit]');
  await expect(model).toBeVisible();
  await expect(add).toBeVisible();
  await expect(voice).toBeVisible();
  await expect(send).toBeVisible();

  await voice.tap();

  const activeToolbar = page.locator('[data-mobile-voice-active="true"]');
  await expect(activeToolbar).toBeVisible();
  await expect(model).toBeHidden();
  await expect(add).toBeHidden();
  await expect(send).toBeVisible();
  await expect(activeToolbar.locator('button:visible')).toHaveCount(2);
  await expect(
    page.locator('[data-web-shell-mobile-editing-actions]'),
  ).toBeHidden();
  await expect(page.locator('[data-web-shell-git-branch]')).toBeHidden();
});

test('keeps a persisted wide sidebar inside the mobile drawer and exposes close', async ({
  page,
}, testInfo) => {
  await page.addInitScript(
    ([key, width]) => {
      window.localStorage.setItem(key, width);
    },
    [SIDEBAR_WIDTH_STORAGE_KEY, '512'] as const,
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  await page.getByRole('button', { name: 'Toggle menu' }).tap();

  const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(drawer).toBeVisible();
  await expect(sidebar).toBeVisible();
  const { drawerWidth, sidebarWidth } = await sidebar.evaluate((element) => ({
    drawerWidth: element.parentElement?.getBoundingClientRect().width ?? 0,
    sidebarWidth: element.getBoundingClientRect().width,
  }));
  expect(sidebarWidth).toBeCloseTo(
    Math.min(Math.max(drawerWidth * 0.85, 220), 420),
    0,
  );
  expect(sidebarWidth).toBeLessThanOrEqual(drawerWidth);

  await page.screenshot({
    path: 'client/e2e/test-results/responsive-sidebar-drawer.png',
    fullPage: true,
  });
  await page.getByRole('button', { name: 'Collapse', exact: true }).tap();
  await expect(drawer).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(
        (key) => window.localStorage.getItem(key),
        SIDEBAR_WIDTH_STORAGE_KEY,
      ),
    )
    .toBe('512');

  await page.setViewportSize({ width: 700, height: 915 });
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  await expect(drawer).toBeVisible();
  await expect
    .poll(() =>
      sidebar.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBeCloseTo(420, 0);
  await page.getByRole('button', { name: 'Collapse', exact: true }).click();
  await expect(drawer).toBeHidden();

  await page.setViewportSize({ width: 1000, height: 915 });
  await expect(sidebar).toBeVisible();
  // Width stays at the mobile-mount clamp: resize re-clamping only shrinks
  // within a session, and the drawer never expands toward the persisted 512.
  await expect
    .poll(() =>
      sidebar.evaluate((element) => element.getBoundingClientRect().width),
    )
    .toBeCloseTo(420, 0);
});

test('tap, type, and Send submit through the shared prompt pipeline', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('Ping from mobile');
  await expect(textarea).toHaveValue('Ping from mobile');

  const send = page.locator('[data-web-shell-composer-submit]');
  await expect(send).toBeEnabled();
  await send.tap();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'Ping from mobile',
  );
  await expect(textarea).toHaveValue('');

  await daemon.sse.split(assistantTextEvent('Pong from fake SSE', { id: 10 }));
  await daemon.sendEvent(turnCompleteEvent('prompt-mobile', { id: 11 }));
  await expect(page.locator('[data-web-shell-message-list]')).toContainText(
    'Pong from fake SSE',
  );
});

test('Enter inserts a newline and does not submit', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('line one');
  const singleLineHeight = (await textarea.boundingBox())!.height;
  await page.keyboard.press('Enter');
  await page.keyboard.type('line two');
  await page.keyboard.press('Enter');
  await page.keyboard.type('line three');

  await expect(textarea).toHaveValue('line one\nline two\nline three');
  expect(daemon.promptRequests()).toHaveLength(0);
  // The textarea auto-grows with its content instead of scrolling inside a
  // single visible line.
  await expect
    .poll(async () => (await textarea.boundingBox())!.height)
    .toBeGreaterThan(singleLineHeight);
});

test('keeps the textarea scrollable once content exceeds the height cap', async ({
  page,
}, testInfo) => {
  // Regression: the textarea is .editorArea's last child and used to inherit
  // `overflow: clip`, which pinned scrollTop to 0 once auto-grow hit the
  // CSS max-height — content beyond the cap became unreachable.
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join(
    '\n',
  );
  await textarea.fill(lines);

  // Auto-grow stops at the cap…
  await expect
    .poll(async () => (await textarea.boundingBox())!.height)
    .toBeGreaterThan(250);
  const metrics = await textarea.evaluate((el) => {
    el.scrollTop = 10_000;
    return {
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop,
      maxHeight: getComputedStyle(el).maxHeight,
    };
  });
  expect(metrics.maxHeight).toBe('300px');
  expect((await textarea.boundingBox())!.height).toBeLessThanOrEqual(304);
  // …and the overflowing content stays reachable by scrolling.
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
  expect(metrics.scrollTop).toBeGreaterThan(0);
  expect(metrics.scrollTop).toBeGreaterThanOrEqual(
    metrics.scrollHeight - metrics.clientHeight - 2,
  );
});

test('slash commands typed as text still execute as commands', async ({
  page,
}, testInfo) => {
  // Typing out a slash command and tapping send executes it at the App layer
  // and dismisses the completion menu.
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('/help');
  await expect(page.locator('[data-web-shell-slash-menu]')).toBeVisible();
  await page.locator('[data-web-shell-composer-submit]').tap();

  await expect(page.locator('[data-web-shell-slash-menu]')).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Help' })).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(0);
  await expect(textarea).toHaveValue('');
});

test('typing / in the touch composer opens the slash menu and selects a skill @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: 'verify-pr',
          description: 'Verify a pull request end to end',
          input: { hint: '<pr>' },
          _meta: { source: 'skill' },
        },
        {
          name: 'review',
          description: 'Review changed code',
          _meta: { source: 'skill' },
        },
      ],
      availableSkills: ['verify-pr', 'review'],
    },
    skills: {
      skills: [
        {
          kind: 'skill',
          name: 'verify-pr',
          description: 'Verify a pull request end to end',
          argumentHint: '<pr>',
          level: 'project',
          status: 'ok',
          modelInvocable: true,
        },
        {
          kind: 'skill',
          name: 'review',
          description: 'Review changed code',
          level: 'bundled',
          status: 'ok',
          modelInvocable: true,
        },
      ],
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.keyboard.type('/');

  const menu = page.locator(
    '[data-web-shell-slash-menu][data-web-shell-mobile-slash-menu]',
  );
  await expect(menu).toBeVisible();
  const verifyOption = menu.getByRole('option', { name: /\/verify-pr/ });
  const reviewOption = menu.getByRole('option', { name: /\/review/ });
  await expect(verifyOption).toBeVisible();
  await expect(reviewOption).toBeVisible();

  const composerBox = await page
    .locator('[data-composer]')
    .first()
    .boundingBox();
  const textareaBox = await page.locator(COMPOSER_TEXTAREA).boundingBox();
  const menuBox = await menu.boundingBox();
  expect(composerBox).not.toBeNull();
  expect(textareaBox).not.toBeNull();
  expect(menuBox).not.toBeNull();
  const viewportWidth = page.viewportSize()!.width;
  expect(menuBox!.x).toBeGreaterThanOrEqual(0);
  expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(viewportWidth + 1);
  // The panel reaches into the composer to cover the editing-keys row, which
  // is unreachable while the menu is open, but stops above the input itself.
  expect(menuBox!.y + menuBox!.height).toBeGreaterThanOrEqual(composerBox!.y);
  expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(textareaBox!.y + 2);

  await page.keyboard.type('ver');
  await expect(verifyOption).toBeVisible();
  await expect(reviewOption).toHaveCount(0);

  await verifyOption.tap();
  await expect(menu).toBeHidden();
  await expect(textarea).toHaveValue('/verify-pr ');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile @ shortcut opens the reference menu at the selection @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 430 });
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await page.route('**/list?*', (route) =>
    route.fulfill({
      json: {
        kind: 'list',
        path: '.',
        entries: [{ name: 'notes.md', kind: 'file', ignored: false }],
        truncated: false,
      },
    }),
  );
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const referenceMenu = page.locator(
    '[data-web-shell-mobile-at-mention-panel]',
  );
  const insertAt = page
    .locator('[data-web-shell-mobile-editing-actions]')
    .getByRole('button', { name: 'Insert @', exact: true });

  await insertAt.tap();
  await expect(textarea).toHaveValue('@');
  await expect(textarea).toBeFocused();
  await expect(referenceMenu).toBeVisible();
  await expect(insertAt).toHaveAttribute('aria-expanded', 'true');
  await insertAt.tap();
  await expect(textarea).toHaveValue('@');
  await expect(referenceMenu).toBeVisible();
  await textarea.press('Escape');
  await expect(referenceMenu).toBeHidden();
  await expect(textarea).toHaveValue('@');

  await textarea.fill('prefixREMOVE suffix');
  await textarea.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(6, 12),
  );
  await insertAt.tap();
  await expect(textarea).toHaveValue('prefix@ suffix');
  await expect(textarea).toBeFocused();
  await expect
    .poll(() =>
      textarea.evaluate(
        (element: HTMLTextAreaElement) => element.selectionStart,
      ),
    )
    .toBe(7);

  await referenceMenu.getByRole('option', { name: /^Files\b/ }).tap();
  await expect(
    referenceMenu.getByRole('textbox', { name: 'Search' }),
  ).toBeFocused();
  await referenceMenu.getByRole('option', { name: /notes\.md/ }).tap();
  await expect(referenceMenu).toBeHidden();
  await expect(textarea).toHaveValue('prefix suffix');
  await expect(textarea).toBeFocused();
  await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
    'notes.md',
  );
  await expect
    .poll(() =>
      textarea.evaluate(
        (element: HTMLTextAreaElement) => element.selectionStart,
      ),
    )
    .toBe(6);
  await page.keyboard.type('!');
  await expect(textarea).toHaveValue('prefix! suffix');
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    '@notes.md\n\nprefix! suffix',
  );
});

test('?composer=codemirror escape hatch forces the CodeMirror path', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?composer=codemirror`,
  );
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(page, daemon, scenario.sessionId);

  await expect(page.locator('.cm-editor')).toBeVisible();
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveCount(0);
});

// The compact tier flex-shares the row down to a 24px floor at 240px and
// grows past 34px from 320px up; the regular tier keeps 34px keys.
function minEditingKeyWidth(viewportWidth: number): number {
  if (viewportWidth <= 240) return 24;
  return viewportWidth >= 320 ? 34 : 26;
}

for (const width of [390, 320, 310, 240]) {
  test(`editing row keeps all 8 editing keys on one row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const textarea = page.locator(COMPOSER_TEXTAREA);
    await textarea.fill('当前草稿 😀\nsecond line');
    const buttons = page
      .locator('[data-web-shell-mobile-editing-actions]')
      .getByRole('button');
    await expect(
      page.getByRole('button', { name: 'Expand editor', exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'Hide keyboard', exact: true }),
    ).toHaveCount(1);
    expect(await buttons.count()).toBe(8);
    const row = page.locator('[data-web-shell-mobile-editing-actions]');
    const rowBox = (await row.boundingBox())!;
    const boxes = await Promise.all(
      (await buttons.all()).map((button) => button.boundingBox()),
    );
    const firstY = boxes[0]!.y;
    for (const bounds of boxes) {
      expect(bounds).not.toBeNull();
      expect(bounds!.width).toBeGreaterThanOrEqual(minEditingKeyWidth(width));
      expect(bounds!.height).toBeGreaterThanOrEqual(34);
      expect(Math.abs(bounds!.y - firstY)).toBeLessThanOrEqual(1);
      expect(bounds!.x).toBeGreaterThanOrEqual(rowBox.x - 1);
      // Containment in the row, not just the viewport: a key that spills past
      // the composer box is still inside a 240px page.
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(
        rowBox.x + rowBox.width + 1,
      );
    }
    expect(
      await row.evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    // Input history is one tap from the editing row, without the Add drawer.
    await page.locator('[data-web-shell-mobile-history]').tap();
    await expect(
      page.locator('[data-web-shell-composer-history-search]'),
    ).toBeVisible();
    await expect(page.locator('[data-web-shell-mobile-add-menu]')).toHaveCount(
      0,
    );
  });
}

test('mobile editing preserves draft, selection and keyboard dismissal @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('检查 😀 draft\nsecond line');
  await textarea.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(3, 5),
  );
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  const expanded = dialog.getByRole('textbox');
  await expect(expanded).toHaveValue('检查 😀 draft\nsecond line');
  expect(
    await expanded.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([3, 5]);
  await expanded.fill('edited 😀\nsecond line');
  await expanded.evaluate((element: HTMLTextAreaElement) => {
    element.setSelectionRange(2, 6);
    element.dispatchEvent(new Event('select', { bubbles: true }));
  });
  await dialog.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(dialog).toBeHidden();
  await expect(textarea).toHaveValue('edited 😀\nsecond line');
  expect(
    await textarea.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([2, 6]);
  await page.getByRole('button', { name: 'Hide keyboard' }).tap();
  await expect(textarea).not.toBeFocused();
  await expect(textarea).toHaveValue('edited 😀\nsecond line');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('expanded editor dialog stays above the software keyboard @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_TEXTAREA).fill('keyboard clearance draft');
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  await expect(dialog).toBeVisible();
  // Opening the dialog blurs the composer textarea, which the harness treats
  // as keyboard dismissal; raise the keyboard only once the dialog is up.
  await setTestSoftwareKeyboard(page, true);
  // The portal variable sync is rAF-debounced and the dialog animates open,
  // so poll the geometry rather than sampling once.
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const box = (await dialog.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(0);
  const expanded = dialog.getByRole('textbox');
  const textBox = (await expanded.boundingBox())!;
  const center = {
    x: textBox.x + textBox.width / 2,
    y: textBox.y + textBox.height / 2,
  };
  expect(
    await page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      const target = document.querySelector(
        '[data-web-shell-expanded-editor] textarea',
      );
      return hit instanceof Node && target?.contains(hit);
    }, center),
  ).toBe(true);
  await page.touchscreen.tap(center.x, center.y);
  await expect(expanded).toBeFocused();
  // The state the fix exists for: the expanded textarea itself holds focus
  // while the keyboard is up. Measure both boxes, not just the container.
  const focusedDialogBox = (await dialog.boundingBox())!;
  const focusedTextBox = (await expanded.boundingBox())!;
  console.log(
    `[focused-keyboard-geometry] ${JSON.stringify({
      viewport: await page.evaluate(() => window.innerHeight),
      keyboardTop: TEST_KEYBOARD_TOP,
      dialog: focusedDialogBox,
      textarea: focusedTextBox,
    })}`,
  );
  expect(focusedDialogBox.y).toBeGreaterThanOrEqual(0);
  expect(focusedDialogBox.y + focusedDialogBox.height).toBeLessThanOrEqual(
    TEST_KEYBOARD_TOP,
  );
  expect(focusedTextBox.y).toBeGreaterThanOrEqual(focusedDialogBox.y);
  expect(focusedTextBox.y + focusedTextBox.height).toBeLessThanOrEqual(
    TEST_KEYBOARD_TOP,
  );
});

test('expanded editor dialog re-centers when the keyboard closes @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await installTestSoftwareKeyboard(page);
  await gotoSession(page, scenario, daemon);
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const dialog = page.locator('[data-web-shell-expanded-editor]');
  await expect(dialog).toBeVisible();
  await setTestSoftwareKeyboard(page, true);
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box ? box.y + box.height : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(TEST_KEYBOARD_TOP);
  const occludedBox = (await dialog.boundingBox())!;
  await setTestSoftwareKeyboard(page, false);
  const viewportHeight = await page.evaluate(() => window.innerHeight);
  await expect
    .poll(async () => {
      const box = await dialog.boundingBox();
      return box
        ? Math.abs(box.y + box.height / 2 - viewportHeight / 2)
        : Number.POSITIVE_INFINITY;
    })
    .toBeLessThanOrEqual(2);
  const box = (await dialog.boundingBox())!;
  expect(box.height).toBeGreaterThan(occludedBox.height);
});

test('expanded mobile editing retains attachment paste and selection exemptions @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await page.locator(COMPOSER_TEXTAREA).fill('keep draft');
  await page.getByRole('button', { name: 'Expand editor' }).tap();
  const expanded = page.locator('[data-web-shell-expanded-editor] textarea');
  const pasteLongText = (selected: boolean) =>
    expanded.evaluate((element: HTMLTextAreaElement, replace) => {
      element.setSelectionRange(0, replace ? element.value.length : 0);
      const clipboard = new DataTransfer();
      clipboard.setData('text/plain', 'pasted line\n'.repeat(250));
      const event = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      });
      element.dispatchEvent(event);
      return event.defaultPrevented;
    }, selected);
  expect(await pasteLongText(true)).toBe(false);
  await expect(
    page.locator('[data-web-shell-composer-attachments]'),
  ).toHaveCount(0);
  expect(await pasteLongText(false)).toBe(true);
  await expect(
    page.locator('[data-web-shell-expanded-attachments]'),
  ).toContainText('Attached files/images: 1');
  await expanded.evaluate((element) => {
    const clipboard = new DataTransfer();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const bytes = Uint8Array.from(
      atob(canvas.toDataURL().split(',')[1]),
      (value) => value.charCodeAt(0),
    );
    clipboard.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: clipboard,
      }),
    );
  });
  await expect(
    page.locator('[data-web-shell-expanded-attachments]'),
  ).toContainText('Attached files/images: 2');
  await page.getByRole('button', { name: 'Done', exact: true }).tap();
  const attachments = page.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toContainText('pasted line');
  await expect(
    page.locator('[data-web-shell-composer-images] img'),
  ).toHaveCount(1);
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue('keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile drawer inserts commands without replacing or submitting the draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('keep my instructions');
  await page.getByRole('button', { name: 'Add to message' }).tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(drawer).toBeVisible();
  await page.getByRole('button', { name: 'All commands', exact: true }).tap();
  await page.getByRole('textbox', { name: 'Search commands' }).fill('goal');
  await drawer.getByRole('button', { name: /^\/goal/ }).tap();
  await expect(drawer).toBeHidden();
  await expect(textarea).toHaveValue('/goal keep my instructions');
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.getByRole('button', { name: 'Add to message' }).tap();
  await page
    .locator('[data-web-shell-mobile-add-menu]')
    .getByRole('button', { name: 'Input history', exact: true })
    .tap();
  await expect(
    page.locator('[data-web-shell-composer-history-search]'),
  ).toBeVisible();
  await page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true })
    .tap();
  await expect(textarea).toHaveValue('/goal keep my instructions');
});

test('mobile stop remains reachable with a queued draft @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('start a turn');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await textarea.fill('keep this follow-up');
  const stop = page.locator('[data-web-shell-composer-stop]');
  await expect(stop).toBeVisible();
  await expect(page.locator('[data-web-shell-composer-submit]')).toBeEnabled();
  await stop.tap();
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
  await expect(textarea).toHaveValue('keep this follow-up');
});

// 412x360 is a smaller phone once the soft keyboard has resized the viewport.
// With attachments the composer fills its cap, leaving less room below the
// header than the search panel's minimum height.
test('mobile history search stays reachable above a soft keyboard @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 360 });
  await page.addInitScript(() =>
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(
        Array.from({ length: 8 }, (_, index) => `saved input ${index + 1}`),
      ),
    ),
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
  await textarea.fill('working draft');
  await page.getByRole('button', { name: 'Add to message' }).tap();
  await page
    .locator('[data-web-shell-mobile-add-menu]')
    .getByRole('button', { name: 'Input history', exact: true })
    .tap();
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  const close = page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true });
  // Polled: the Add drawer's closing overlay briefly covers the page.
  for (const control of [search, close]) {
    await expect.poll(() => isUncovered(control, { topEdge: true })).toBe(true);
  }
  // Not even the panel's minimum height fits, so it overlaps the composer.
  const shift = await search.evaluate(
    (element) =>
      element
        .closest<HTMLElement>('[style*="--chat-editor-search-shift"]')
        ?.style.getPropertyValue('--chat-editor-search-shift') ?? null,
  );
  expect(shift).not.toBeNull();
  expect(Number.parseFloat(shift!)).toBeGreaterThan(0);
  await close.tap();
  await expect(textarea).toHaveValue('working draft');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile context icon is centered in a compact toolbar target @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    state: {
      models: {
        currentModelId: 'qwen-test',
        availableModels: [
          { modelId: 'qwen-test', name: 'Qwen Test', contextLimit: 100_000 },
        ],
      },
    },
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens: 1000 } },
      },
    },
  });
  const context = page.locator('[data-web-shell-context-usage]');
  await expect(context).toBeVisible();
  const button = (await context.boundingBox())!;
  const icon = (await context.locator('svg').boundingBox())!;
  expect(button.width).toBe(44);
  expect(button.height).toBe(44);
  for (const selector of [
    '[data-web-shell-model-button]',
    '[data-web-shell-mode-button]',
  ]) {
    const target = (await page.locator(selector).boundingBox())!;
    expect(target.width).toBeGreaterThanOrEqual(44);
    expect(target.height).toBeGreaterThanOrEqual(44);
  }
  expect(
    Math.abs(icon.x + icon.width / 2 - button.x - button.width / 2),
  ).toBeLessThanOrEqual(1);
  const send = (await page
    .locator('[data-web-shell-composer-submit]')
    .boundingBox())!;
  expect(send.x - button.x - button.width).toBeGreaterThanOrEqual(0);
  expect(send.x - button.x - button.width).toBeLessThanOrEqual(4);
  const add = (await page
    .getByTestId('composer-add-menu-trigger')
    .boundingBox())!;
  const approval = (await page
    .locator('[data-web-shell-mode-button]')
    .boundingBox())!;
  expect(approval.x - add.x - add.width).toBe(0);
  await page.locator('[data-web-shell-composer]').screenshot({
    path: testInfo.outputPath('mobile-toolbar-spacing.png'),
  });
  await page.setViewportSize({ width: 1200, height: 844 });
  const percentage = context.locator('span[aria-hidden="true"]');
  await expect
    .poll(() =>
      percentage.evaluate((element) => {
        const label = element.getBoundingClientRect();
        const target = element.closest('button')!.getBoundingClientRect();
        return (
          label.width > 0 &&
          label.left >= target.left &&
          label.right <= target.right
        );
      }),
    )
    .toBe(true);
});

async function expectInlineEditingKeysUsable(
  actions: Locator,
  editingKeys: Locator,
  viewportWidth: number,
) {
  const buttons = await editingKeys.locator('button').all();
  expect(buttons).toHaveLength(8);
  const actionsBox = (await actions.boundingBox())!;
  const minKeyWidth = minEditingKeyWidth(viewportWidth);
  const boxes = await Promise.all(
    buttons.map((button) => button.boundingBox()),
  );
  const firstKeyY = boxes[0]!.y;
  for (let index = 0; index < buttons.length; index++) {
    const box = boxes[index]!;
    expect(box).not.toBeNull();
    expect(Math.abs(box.y - firstKeyY)).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(minKeyWidth);
    expect(box.height).toBeGreaterThanOrEqual(34);
    expect(box.x).toBeGreaterThanOrEqual(actionsBox.x - 1);
    expect(box.x + box.width).toBeLessThanOrEqual(viewportWidth);
    if (index > 0) {
      const previous = boxes[index - 1]!;
      expect(box.x).toBeGreaterThanOrEqual(previous.x + previous.width - 0.5);
    }
    const visible = await buttons[index]!.evaluate(
      (element) => getComputedStyle(element).visibility !== 'hidden',
    );
    if (!visible) continue;
    const hitCheck = await buttons[index]!.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const cx = rect.x + rect.width / 2;
      const points = [
        [cx, rect.y + rect.height / 2],
        [cx, rect.y - 3.5],
        [cx, rect.y + rect.height + 3.5],
      ] as const;
      return points.every(([x, y]) => {
        const hit = document.elementFromPoint(x, y);
        return hit !== null && (hit === element || element.contains(hit));
      });
    });
    expect(hitCheck).toBe(true);
  }
}

test('iPad touch composer shares the single editing row with workspace and git without wrapping @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  const scenario = createGitWorkspaceScenario();
  scenario.capabilities.workspaces![0]!.cwd = `/tmp/${'long-workspace-name-'.repeat(4)}`;
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    primary: false,
    trusted: true,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  const workspace = actions.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  const branch = actions.locator('[data-web-shell-git-branch]');
  const caretUp = actions.locator('[data-web-shell-mobile-caret-up]');
  const expand = actions.getByRole('button', {
    name: 'Expand editor',
    exact: true,
  });
  await expect(workspace).toBeVisible({ timeout: 10_000 });
  await expect(branch).toBeVisible();
  const chevron = branch.locator(':scope > svg');
  await expect(chevron).toHaveCSS('width', '9px');
  await expect(chevron).toHaveCSS('height', '9px');
  await expect(expand.locator('svg')).toHaveCSS('width', '18px');
  const workspaceBox = (await workspace.boundingBox())!;
  const branchBox = (await branch.boundingBox())!;
  const caretUpBox = (await caretUp.boundingBox())!;
  const expandBox = (await expand.boundingBox())!;
  const workspaceCenterY = workspaceBox.y + workspaceBox.height / 2;
  const branchCenterY = branchBox.y + branchBox.height / 2;
  const expandCenterY = expandBox.y + expandBox.height / 2;
  expect(Math.abs(workspaceCenterY - expandCenterY)).toBeLessThanOrEqual(1);
  expect(Math.abs(branchCenterY - expandCenterY)).toBeLessThanOrEqual(1);
  expect(branchBox.x + branchBox.width).toBeLessThanOrEqual(caretUpBox.x);
  await expectInlineEditingKeysUsable(
    actions,
    actions.locator('[data-web-shell-mobile-editing-keys]'),
    1024,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    1024,
  );
});

test('ordinary branch picker preserves an unconfirmed New Branch draft across mobile placement changes @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const workspaceCwd = `/tmp/${'long-workspace-name-'.repeat(4)}`;
  const scenario = createGitWorkspaceScenario({
    gitStatus: { v: 2, workspaceCwd, branch: 'main' },
  });
  scenario.capabilities.workspaces![0]!.cwd = workspaceCwd;
  // An untrusted primary workspace disables GitModePopover and falls back to
  // the ordinary BranchPickerPopover on the composer chip.
  scenario.capabilities.workspaces![0]!.trusted = false;
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const branchChip = page.locator('[data-web-shell-git-branch]');
  await expect(branchChip).toBeVisible({ timeout: 10_000 });
  await branchChip.tap();
  const newBranchAction = page.getByRole('button', { name: 'New Branch…' });
  await expect(newBranchAction).toBeVisible({ timeout: 10_000 });
  await newBranchAction.tap();
  const newBranchInput = page.getByPlaceholder('Branch name');
  await expect(newBranchInput).toBeVisible();
  await newBranchInput.fill('feature/preserved-across-tier');

  for (const width of [528, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(newBranchInput).toBeVisible();
    await expect(newBranchInput).toHaveValue('feature/preserved-across-tier');
  }

  // Explicitly closing and reopening the popover resets the form draft.
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(newBranchInput).toHaveCount(0);
  await branchChip.tap();
  await expect(page.getByRole('button', { name: 'New Branch…' })).toBeVisible();
  await expect(newBranchInput).toHaveCount(0);
});

for (const width of [240, 310, 320, 345, 390, 460, 480]) {
  test(`mobile workspace opens on the first tap and keeps editing controls on one row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const workspaceCwd = `/tmp/${'long-workspace-name-'.repeat(6)}`;
    const scenario = createGitWorkspaceScenario({
      gitStatus: { v: 2, workspaceCwd, branch: 'main' },
    });
    scenario.capabilities.workspaces![0]!.cwd = workspaceCwd;
    scenario.capabilities.workspaces!.push({
      id: 'secondary',
      cwd: '/tmp/another-project',
      primary: false,
      trusted: true,
    });
    await installScenario(page, scenario, testInfo);
    await page.goto('/');
    const textarea = page.locator(COMPOSER_TEXTAREA);
    const composer = page.locator('[data-web-shell-composer]');
    const actions = composer.locator('[data-web-shell-mobile-editing-actions]');
    const editingKeys = composer.locator(
      '[data-web-shell-mobile-editing-keys]',
    );
    const workspace = composer.locator('button[aria-label="Workspace"]');
    const keyboard = composer.getByRole('button', {
      name: 'Hide keyboard',
      exact: true,
    });

    await expect(workspace).toBeVisible({ timeout: 10_000 });
    const idleEditingHeight = (await editingKeys.boundingBox())!.height;

    const workspaceBeforeTap = (await workspace.boundingBox())!;
    expect(workspaceBeforeTap.height).toBeGreaterThanOrEqual(44);
    expect(workspaceBeforeTap.width).toBeGreaterThanOrEqual(44);
    const gitHeight = await composer
      .locator('[data-web-shell-git-branch]')
      .evaluate((element) => element.getBoundingClientRect().height);
    const gitWidth = await composer
      .locator('[data-web-shell-git-branch]')
      .evaluate((element) => element.getBoundingClientRect().width);
    expect(gitHeight).toBeGreaterThanOrEqual(44);
    expect(gitWidth).toBeGreaterThanOrEqual(44);
    const value = workspace.locator('[data-slot="select-value"]');
    const initialWorkspaceLabel = await value.innerText();
    if (await value.isVisible()) {
      expect(
        await value.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      ).toBe(true);
    }
    await expect(workspace).toHaveAttribute('aria-expanded', 'false');
    await workspace.tap();
    await expect(workspace).toHaveAttribute('aria-expanded', 'true');
    const workspaceMenu = page.getByRole('menu');
    const workspaceOptions = page.getByRole('menuitemradio');
    await expect(workspaceMenu).toBeVisible();
    const workspaceAfterTap = (await workspace.boundingBox())!;
    expect(workspaceAfterTap.y).toBeCloseTo(workspaceBeforeTap.y, 0);
    await expect(workspaceOptions).toHaveCount(2);
    await expect(workspaceOptions.first()).toBeVisible();
    await expect.poll(() => isUncovered(workspaceOptions.first())).toBe(true);
    await workspaceOptions.nth(1).tap();
    await expect(workspaceMenu).toHaveCount(0);
    await expect(value).toHaveText('another-project');
    await expect(value).not.toHaveText(initialWorkspaceLabel);

    const branchLabel = composer.locator('[data-web-shell-git-branch-label]');
    if (width >= 460) {
      // Medium iPad split: workspace and compact git share the single editing row.
      await expect(
        actions.locator('button[aria-label="Workspace"]'),
      ).toHaveCount(1);
      await expect(
        actions.locator('[data-web-shell-git-branch]'),
      ).toBeVisible();
      await expect(
        composer.locator('[data-web-shell-composer-context-row]'),
      ).toHaveCount(0);
    } else {
      // Narrow phone (scheme 3A): workspace and git live in the single-row strip
      // below the composer while blurred, and hide on focus.
      const belowRow = composer.locator(
        '[data-web-shell-composer-context-row]',
      );
      await expect(belowRow).toHaveCount(1);
      await expect(
        actions.locator('button[aria-label="Workspace"]'),
      ).toHaveCount(0);
      const composerWidth = await composer.evaluate(
        (element) =>
          element
            .querySelector('[data-web-shell-composer-surface]')!
            .getBoundingClientRect().width,
      );
      if (width <= 320 || composerWidth <= 320) {
        await expect(value).toBeHidden();
        await expect(branchLabel).toBeHidden();
      } else {
        await expect(branchLabel).toBeVisible();
      }
      await expect(workspace).toBeVisible();
      await expect(
        belowRow.locator('[data-web-shell-git-branch]'),
      ).toBeVisible();
    }

    await textarea.tap();
    await expect(keyboard).toBeVisible();
    const focusedEditingHeight = (await editingKeys.boundingBox())!.height;
    expect(
      Math.abs(focusedEditingHeight - idleEditingHeight),
    ).toBeLessThanOrEqual(1);

    await expectInlineEditingKeysUsable(actions, editingKeys, width);

    if (width >= 460) {
      const workspaceBox = (await workspace.boundingBox())!;
      const caretUpBox = (await editingKeys
        .locator('[data-web-shell-mobile-caret-up]')
        .boundingBox())!;
      const workspaceCenterY = workspaceBox.y + workspaceBox.height / 2;
      const caretCenterY = caretUpBox.y + caretUpBox.height / 2;
      expect(Math.abs(workspaceCenterY - caretCenterY)).toBeLessThanOrEqual(1);
      expect(workspaceBox.x + workspaceBox.width).toBeLessThanOrEqual(
        caretUpBox.x,
      );
    } else {
      await expect(
        composer.locator('[data-web-shell-composer-context-row]'),
      ).toHaveCount(0);
    }

    await textarea.evaluate((element) => element.blur());
    await expect(keyboard).toBeHidden();
    await expect(
      composer.locator('button[aria-label="Hide keyboard"]'),
    ).toHaveCSS('visibility', 'hidden');

    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await composer.screenshot({
      path: testInfo.outputPath(`mobile-composer-${width}.png`),
    });
  });
}

test('mobile compact branch keeps a visible conflict indicator and usable menu @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: 'main',
      conflicted: 1,
    },
  });
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    primary: false,
    trusted: true,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const branch = page.getByTestId('git-mode-chip');
  await expect(branch).toBeVisible({ timeout: 10_000 });
  await expect(branch).toHaveAttribute(
    'aria-label',
    'Git mode: main — 1 conflicted',
  );
  const indicator = branch.locator('[data-tone="error"]');
  await expect(indicator).toHaveCount(1);
  await expect(indicator).toBeVisible();
  const indicatorBounds = (await indicator.boundingBox())!;
  expect(indicatorBounds.width).toBeGreaterThanOrEqual(7);
  expect(indicatorBounds.height).toBeGreaterThanOrEqual(7);
  expect(
    await indicator.evaluate((element) => getComputedStyle(element).display),
  ).not.toBe('none');
  await page.screenshot({
    path: testInfo.outputPath('branch-conflict-320.png'),
  });
  await branch.tap();
  await expect(branch).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('radio', { name: /Worktree/ })).toBeVisible();
});

// 412x450 is a Pixel 7 once the soft keyboard has resized the viewport. Under
// scheme 3A, workspace and branch sit on a single row below the composer while
// blurred and hide once the textarea focuses so attachments stay reachable.
test('mobile attachments stay reachable above a soft keyboard @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 450 });
  const scenario = createGitWorkspaceScenario({
    gitStatus: {
      v: 2,
      workspaceCwd: '/tmp/qwen-web-shell-e2e',
      branch: `feature/${'a'.repeat(60)}`,
    },
  });
  scenario.capabilities.workspaces!.push({
    id: 'secondary',
    cwd: '/tmp/another-project',
    trusted: true,
    primary: false,
  });
  await installScenario(page, scenario, testInfo);
  await page.goto('/');
  const belowRow = page.locator('[data-web-shell-composer-context-row]');
  const branch = belowRow.locator('[data-web-shell-git-branch]');
  const workspace = belowRow.getByRole('button', {
    name: 'Workspace',
    exact: true,
  });
  await expect(branch).toBeVisible({ timeout: 10_000 });
  expect(
    Math.abs(
      (await branch.boundingBox())!.y - (await workspace.boundingBox())!.y,
    ),
  ).toBeLessThanOrEqual(1);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await expect(belowRow).toHaveCount(0);
  await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
  const remove = page.getByRole('button', { name: 'Remove notes-two.txt' });
  await expect(remove).toBeAttached();
  // The strip caps its own height, so the trailing card is scrolled to first.
  const strip = page.locator('[data-web-shell-composer-attachments]');
  await expect
    .poll(async () => {
      await strip.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
      });
      return isUncovered(remove);
    })
    .toBe(true);
});

// 480x360 keeps the medium inline context row mounted while staying below the
// height at which the strip stays readable (see the design doc), so the strip
// is a sliver either way; what the height-cap rule must hold even there is
// that showing the workspace row never shrinks it.
test('mobile workspace row does not shrink the attachments strip @smoke', async ({
  page,
}, testInfo) => {
  const stripHeight = async (
    target: Page,
    scenario: WebShellDaemonScenario,
    withRow: boolean,
  ): Promise<{
    height: number;
    inlineContextCount: number;
    inlineContextHeight: string;
  }> => {
    await target.setViewportSize({ width: 480, height: 360 });
    await installScenario(target, scenario, testInfo);
    await target.goto('/');
    const textarea = target.locator(COMPOSER_TEXTAREA);
    await expect(textarea).toBeVisible();
    if (withRow) {
      await expect(target.locator('[data-web-shell-git-branch]')).toBeVisible({
        timeout: 10_000,
      });
    }
    await textarea.tap();
    await pasteFiles(textarea, ['first.png', 'notes-one.txt', 'notes-two.txt']);
    const strip = target.locator('[data-web-shell-composer-attachments]');
    // Attached, not visible: when the cap rule is broken the strip collapses
    // to 0px, and the comparison below — not the wait — should be what fails.
    await expect(strip).toBeAttached();
    return {
      height: await strip.evaluate(
        (element) => element.getBoundingClientRect().height,
      ),
      inlineContextCount: await target
        .locator('[data-web-shell-mobile-editing-actions]')
        .locator('[class*="mobileContextRow"]')
        .count(),
      inlineContextHeight: await target.evaluate(() =>
        getComputedStyle(
          document.querySelector('[data-web-shell-mobile-editing-actions]')!,
        ).getPropertyValue('--chat-editor-context-row-height'),
      ),
    };
  };
  const withRow = await stripHeight(page, createGitWorkspaceScenario(), true);
  const secondPage = await page.context().newPage();
  try {
    const withoutRow = await stripHeight(
      secondPage,
      createWebShellDaemonScenario(),
      false,
    );
    expect(withRow.inlineContextCount).toBe(1);
    expect(withRow.inlineContextHeight).toBe('44px');
    expect(withoutRow.inlineContextCount).toBe(0);
    expect(withoutRow.inlineContextHeight).toBe('');
    expect(withRow.height).toBeGreaterThanOrEqual(withoutRow.height);
  } finally {
    await secondPage.close();
  }
});

// Pastes each file as its own clipboard event, like a phone keyboard does.
async function pasteFiles(textarea: Locator, names: string[]): Promise<void> {
  await textarea.evaluate(async (element, fileNames) => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 90;
    const png = await new Promise<Blob>((resolve) =>
      canvas.toBlob((blob) => resolve(blob!), 'image/png'),
    );
    for (const name of fileNames) {
      const data = new DataTransfer();
      data.items.add(
        name.endsWith('.png')
          ? new File([png], name, { type: 'image/png' })
          : new File(['notes\n'], name, { type: 'text/plain' }),
      );
      element.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: data,
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }, names);
}

// True when the control is topmost at its centre and, with `topEdge`, also
// just inside its top edge, so a control half under the header cannot pass.
function isUncovered(
  control: Locator,
  { topEdge = false } = {},
): Promise<boolean> {
  return control.evaluate((element, checkTopEdge) => {
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const ys = [rect.top + rect.height / 2];
    if (checkTopEdge) ys.push(rect.top + 1);
    return ys.every((y) => {
      const hit = document.elementFromPoint(x, y);
      return element === hit || element.contains(hit);
    });
  }, topEdge);
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(page, daemon, scenario.sessionId);
}

async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

function firstRequestBody(
  requests: readonly DaemonRequestRecord[],
): Record<string, unknown> {
  const request = requests[0];
  if (!request) throw new Error('Expected a recorded daemon request.');
  expect(typeof request.body).toBe('object');
  expect(request.body).not.toBeNull();
  return request.body as Record<string, unknown>;
}

function expectPromptBodyToContainText(
  body: Record<string, unknown>,
  text: string,
): void {
  const prompt = body['prompt'];
  expect(Array.isArray(prompt)).toBe(true);
  const blocks = prompt as readonly unknown[];
  expect(
    blocks.some(
      (block) =>
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>)['type'] === 'text' &&
        (block as Record<string, unknown>)['text'] === text,
    ),
  ).toBe(true);
}

test('mobile history search restores results and draft focus @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 240, height: 700 });
  await page.addInitScript(() =>
    localStorage.setItem(
      'qwen-web-shell-history',
      JSON.stringify(['older saved input', 'newer saved input']),
    ),
  );
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('working draft');
  const open = async () => {
    await page.getByRole('button', { name: 'Add to message' }).tap();
    await page
      .locator('[data-web-shell-mobile-add-menu]')
      .getByRole('button', { name: 'Input history', exact: true })
      .tap();
  };
  await open();
  const search = page.locator('[data-web-shell-composer-history-search]');
  await expect(search).toBeFocused();
  expect((await search.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(search).toHaveCSS('font-size', '16px');
  await search.fill('older');
  await page.getByRole('button', { name: /older saved input/ }).tap();
  await expect(textarea).toHaveValue('older saved input');
  await expect(textarea).toBeFocused();
  await textarea.fill('another draft');
  await open();
  await page
    .locator('[data-web-shell-composer-surface]')
    .getByRole('button', { name: 'close', exact: true })
    .tap();
  await expect(textarea).toHaveValue('another draft');
  await expect(textarea).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile Shell entry closes the drawer and returns editor focus @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('keep draft');
  await page.getByRole('button', { name: 'Add to message', exact: true }).tap();
  await page.getByRole('button', { name: 'Shell mode', exact: true }).tap();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('keep draft');
  await expect(
    page
      .locator('[data-web-shell-mobile-editing-actions]')
      .getByRole('button', { name: 'Exit Shell', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: 'Add to message', exact: true }).tap();
  const drawer = page.locator('[data-web-shell-mobile-add-menu]');
  await expect(
    drawer.getByRole('button', { name: 'All commands', exact: true }),
  ).toHaveCount(0);
  await expect(
    drawer.getByRole('button', { name: 'Skills', exact: true }),
  ).toHaveCount(0);
  await drawer.getByRole('button', { name: 'Exit Shell', exact: true }).tap();
  await expect(textarea).toBeFocused();
  await expect(textarea).toHaveValue('keep draft');
  expect(daemon.promptRequests()).toHaveLength(0);
});

for (const width of [240, 360]) {
  test(`mobile Shell mode keeps every editing key on one visible row at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoSession(page, scenario, daemon);
    const textarea = page.locator(COMPOSER_TEXTAREA);
    await textarea.fill('!pwd');
    await page
      .getByRole('button', { name: 'Add to message', exact: true })
      .tap();
    await page.getByRole('button', { name: 'Shell mode', exact: true }).tap();
    const actions = page.locator('[data-web-shell-mobile-editing-actions]');
    await expect(page.locator('[data-web-shell-mobile-add-menu]')).toHaveCount(
      0,
    );
    await expect(
      actions.getByRole('button', { name: 'Exit Shell', exact: true }),
    ).toHaveCount(0);

    const buttons = actions.getByRole('button');
    await expect(buttons).toHaveCount(8);
    const actionBox = (await actions.boundingBox())!;
    for (const button of await buttons.all()) {
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(minEditingKeyWidth(width));
      expect(box.height).toBe(36);
      expect(Math.abs(box.y - actionBox.y)).toBeLessThanOrEqual(5);
      expect(box.x).toBeGreaterThanOrEqual(actionBox.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(
        actionBox.x + actionBox.width + 1,
      );
      const hitAreas = await button.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        return [rect.y - 3.5, rect.y + rect.height + 3.5].every((y) => {
          const hit = document.elementFromPoint(x, y);
          return hit === element || element.contains(hit);
        });
      });
      expect(hitAreas).toBe(true);
    }
    expect(
      await actions.evaluate((el) => el.scrollWidth - el.clientWidth <= 1),
    ).toBe(true);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);

    // The shell exit stays available in the Add drawer, outside the 7-key row.
    await page
      .getByRole('button', { name: 'Add to message', exact: true })
      .tap();
    const drawer = page.getByRole('dialog', { name: 'Add to message' });
    await drawer.getByRole('button', { name: 'Exit Shell', exact: true }).tap();
    await expect(textarea).toBeFocused();
    await expect(textarea).toHaveValue('!pwd');

    // The trailing Expand editor action is directly tappable without scrolling
    // the editing row horizontally on a 240px viewport.
    await actions
      .getByRole('button', { name: 'Expand editor', exact: true })
      .tap();
    await expect(
      page.locator('[data-web-shell-expanded-editor]'),
    ).toBeVisible();
    await page.screenshot({
      path: testInfo.outputPath(`shell-expanded-${width}.png`),
    });
  });
}

function boxesOverlap(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean {
  return (
    a.x < b.x + b.width - 1 &&
    a.x + a.width > b.x + 1 &&
    a.y < b.y + b.height - 1 &&
    a.y + a.height > b.y + 1
  );
}

test('mobile composer collapses to reclaim reading height, preserves draft, and expands without opening the keyboard @smoke', async ({
  page,
}, testInfo) => {
  const historyEvents = Array.from({ length: 12 }, (_, index) => [
    userTextEvent(`User question ${index + 1}`, {
      id: index * 3 + 1,
    }),
    assistantTextEvent(
      `Detailed answer ${index + 1} with enough vertical prose to fill the mobile reading viewport cleanly.`,
      { id: index * 3 + 2 },
    ),
    turnCompleteEvent(`prompt-history-${index + 1}`, { id: index * 3 + 3 }),
  ]).flat();
  const scenario = createWebShellDaemonScenario({ events: historyEvents });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const messageList = page.locator('[data-web-shell-message-list]');
  const composer = page.locator('[data-web-shell-composer]');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(messageList).toContainText('Detailed answer 12');

  const expandedListHeight = (await messageList.boundingBox())!.height;

  // Focus textarea -> slot 6 shows Hide keyboard.
  await textarea.fill('unsent reading draft');
  const hideKeyboard = page.getByRole('button', {
    name: 'Hide keyboard',
    exact: true,
  });
  await expect(hideKeyboard).toBeVisible();
  await expect(
    page.locator('[data-web-shell-mobile-collapse-composer]'),
  ).toHaveCount(0);
  const slot6FocusedBox = (await hideKeyboard.boundingBox())!;

  // First tap dismisses the keyboard; slot 6 switches in place to Hide input.
  await hideKeyboard.tap();
  await expect(textarea).not.toBeFocused();
  const collapseButton = page.locator(
    '[data-web-shell-mobile-collapse-composer]',
  );
  await expect(collapseButton).toBeVisible();
  await expect(collapseButton).toHaveAttribute('aria-label', 'Hide input');
  const slot6BlurredBox = (await collapseButton.boundingBox())!;
  expect(Math.abs(slot6BlurredBox.x - slot6FocusedBox.x)).toBeLessThanOrEqual(
    1.5,
  );
  expect(Math.abs(slot6BlurredBox.y - slot6FocusedBox.y)).toBeLessThanOrEqual(
    1.5,
  );

  await page.screenshot({
    path: testInfo.outputPath('mobile-composer-before-collapse.png'),
  });

  // Second tap collapses the composer to reclaim reading height.
  await collapseButton.tap();
  await expect(composer).toBeHidden();
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  await expect(expandButton).toBeVisible();
  await expect(expandButton).toHaveAttribute(
    'aria-label',
    'Show input (unsent draft)',
  );
  const draftDot = page.locator(
    '[data-web-shell-collapsed-composer-draft-dot]',
  );
  await expect(draftDot).toBeVisible();
  const dotGeometry = await draftDot.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      width: rect.width,
      height: rect.height,
      opacity: cs.opacity,
      borderRadius: cs.borderRadius,
      backgroundColor: cs.backgroundColor,
    };
  });
  expect(dotGeometry.width).toBeGreaterThanOrEqual(8);
  expect(dotGeometry.height).toBeGreaterThanOrEqual(8);
  expect(dotGeometry.opacity).toBe('1');
  expect(dotGeometry.borderRadius).toBe('50%');
  expect(dotGeometry.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');

  await expect
    .poll(async () => (await messageList.boundingBox())!.height)
    .toBeGreaterThanOrEqual(expandedListHeight + 150);

  // Immediately after collapse (without a manual post-collapse scroll), the
  // last assistant message clears above the floating expand button.
  const lastAnswer = messageList.getByText('Detailed answer 12').last();
  await expect(lastAnswer).toBeVisible();
  const lastAnswerBox = (await lastAnswer.boundingBox())!;
  const expandBox = (await expandButton.boundingBox())!;
  expect(expandBox.width).toBeGreaterThanOrEqual(44);
  expect(expandBox.height).toBeGreaterThanOrEqual(44);
  expect(lastAnswerBox.y + lastAnswerBox.height).toBeLessThanOrEqual(
    expandBox.y + 1,
  );

  await page.screenshot({
    path: testInfo.outputPath('mobile-composer-collapsed.png'),
  });

  // Expanding brings back the composer without auto-focusing the textarea and
  // keeps the unsent draft intact for submission.
  await expandButton.tap();
  await expect(composer).toBeVisible();
  await expect(expandButton).toHaveCount(0);
  await expect(textarea).not.toBeFocused();
  await expect(textarea).toHaveValue('unsent reading draft');

  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'unsent reading draft',
  );
});

test('collapsed mobile composer omits Stop while running, shows a non-destructive running ring on Expand, and clears cleanly on 320px viewports @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 320, height: 844 });
  const historyEvents = Array.from({ length: 14 }, (_, index) => [
    userTextEvent(`Prompt ${index + 1}`, { id: index * 3 + 1 }),
    assistantTextEvent(
      `Response ${index + 1} with multiline content to ensure scrolling is active on 320px.`,
      { id: index * 3 + 2 },
    ),
    turnCompleteEvent(`prompt-320-${index + 1}`, { id: index * 3 + 3 }),
  ]).flat();
  const scenario = createWebShellDaemonScenario({ events: historyEvents });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  // Start a streaming turn and emit an active todo_write so both the running
  // expand indicator and floating TodoPanel are active on the 320px viewport.
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('run long analysis');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await daemon.sendEvent(
    toolCallEvent(
      'todo-call-mobile-collapse',
      'todo_write',
      {
        todos: [
          {
            id: 't1',
            content: 'Inspect long diff output',
            status: 'in_progress',
          },
          { id: 't2', content: 'Verify narrow layout', status: 'pending' },
        ],
      },
      {
        id: 100,
        rawOutput: {
          todos: [
            {
              id: 't1',
              content: 'Inspect long diff output',
              status: 'in_progress',
            },
            { id: 't2', content: 'Verify narrow layout', status: 'pending' },
          ],
        },
      },
    ),
  );
  await textarea.evaluate((el) => el.blur());

  // The editing row still stays within bounds at 320px.
  const actions = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(actions.getByRole('button')).toHaveCount(8);
  expect(
    await actions.evaluate((el) => el.scrollWidth - el.clientWidth <= 1),
  ).toBe(true);

  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  const fabButtons = page.locator(
    '[data-web-shell-collapsed-composer-fab] button',
  );
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  const runningIndicator = page.locator(
    '[data-web-shell-collapsed-composer-running-indicator]',
  );
  await expect(
    page.locator('[data-web-shell-collapsed-composer-stop]'),
  ).toHaveCount(0);
  await expect(fabButtons).toHaveCount(1);
  await expect(expandButton).toBeVisible();
  await expect(expandButton).toHaveAttribute(
    'aria-label',
    'Show input (response in progress)',
  );
  await expect(runningIndicator).toBeVisible();

  const ringMetrics = await runningIndicator.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      width: rect.width,
      height: rect.height,
      pointerEvents: cs.pointerEvents,
      borderRadius: cs.borderRadius,
      borderTopColor: cs.borderTopColor,
      animationName: cs.animationName,
    };
  });
  expect(ringMetrics.width).toBeGreaterThanOrEqual(43);
  expect(ringMetrics.height).toBeGreaterThanOrEqual(43);
  expect(ringMetrics.pointerEvents).toBe('none');
  expect(ringMetrics.borderRadius).toBe('50%');
  expect(ringMetrics.borderTopColor).not.toBe('rgba(0, 0, 0, 0)');
  expect(ringMetrics.animationName).not.toBe('none');

  // Scroll up with an explicit user-scroll intent event so MessageList leaves
  // follow-bottom mode even during the post-collapse bottomOverlayInset
  // scroll cooldown (notably on WebKit).
  const messageList = page.locator('[data-web-shell-message-list]');
  const scrollToBottom = page.getByRole('button', {
    name: 'Scroll to bottom',
    exact: true,
  });
  await expect
    .poll(async () => {
      await messageList.evaluate((el) => {
        el.dispatchEvent(new Event('touchstart', { bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      });
      return scrollToBottom.isVisible();
    })
    .toBe(true);

  const expandBox = (await expandButton.boundingBox())!;
  const scrollBox = (await scrollToBottom.boundingBox())!;
  expect(expandBox.width).toBeGreaterThanOrEqual(44);
  expect(expandBox.height).toBeGreaterThanOrEqual(44);
  expect(boxesOverlap(expandBox, scrollBox)).toBe(false);

  const todoPanel = page.getByRole('region', {
    name: 'Current tasks',
    exact: true,
  });
  await expect(todoPanel).toBeVisible();
  const todoBox = (await todoPanel.boundingBox())!;
  expect(boxesOverlap(expandBox, todoBox)).toBe(false);
  expect(boxesOverlap(scrollBox, todoBox)).toBe(false);
  expect(todoBox.y + todoBox.height).toBeLessThanOrEqual(expandBox.y + 1);
  expect(scrollBox.y + scrollBox.height).toBeLessThanOrEqual(todoBox.y + 1);

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );

  // Scroll back to the bottom and verify the bottom-most transcript block
  // (after status rows and the emitted todo_write card) clears above the
  // floating TodoPanel + collapsed expand FAB.
  await messageList.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  const bottomMostBlock = messageList.locator(':scope > *').last();
  await expect(bottomMostBlock).toBeVisible();
  const bottomMostBox = (await bottomMostBlock.boundingBox())!;
  expect(bottomMostBox.y + bottomMostBox.height).toBeLessThanOrEqual(
    todoBox.y + 1,
  );

  await page.screenshot({
    path: testInfo.outputPath('mobile-composer-collapsed-320-running.png'),
  });

  // Tapping Expand restores the composer without cancelling or opening the
  // keyboard; cancelling happens from the in-composer Stop button, and once
  // settled, re-collapsing drops the running indicator ring.
  await expandButton.tap();
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(textarea).not.toBeFocused();
  expect(
    daemon.requests.some((request) => request.path.endsWith('/cancel')),
  ).toBe(false);

  const composerStop = page
    .locator('[data-web-shell-composer]')
    .getByRole('button', { name: 'Stop', exact: true });
  await expect(composerStop).toBeVisible();
  await composerStop.tap();
  await expect
    .poll(() =>
      daemon.requests.some((request) => request.path.endsWith('/cancel')),
    )
    .toBe(true);
  await daemon.sendEvent(
    turnCompleteEvent('prompt-cancel-320', {
      id: 101,
    }),
  );

  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  await expect(expandButton).toBeVisible();
  await expect(expandButton).toHaveAttribute('aria-label', 'Show input');
  await expect(runningIndicator).toHaveCount(0);
});

test('collapsed mobile composer stacks scroll-to-bottom above the running expand FAB at 240px without exposing Stop @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 240, height: 844 });
  const historyEvents = Array.from({ length: 14 }, (_, index) => [
    userTextEvent(`Narrow prompt ${index + 1}`, { id: index * 3 + 1 }),
    assistantTextEvent(
      `Narrow reply ${index + 1} with enough vertical prose to make the 240px transcript scrollable.`,
      { id: index * 3 + 2 },
    ),
    turnCompleteEvent(`prompt-240-${index + 1}`, { id: index * 3 + 3 }),
  ]).flat();
  const scenario = createWebShellDaemonScenario({
    events: historyEvents,
    btwAnswer:
      'Side answer line one\nSide answer line two for 240px clearance.',
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  const textarea = page.locator(COMPOSER_TEXTAREA);
  // Open an active /btw card first so we verify the stacked scroll-to-bottom
  // button at <=280px clears both the collapsed expand FAB below and the
  // /btw card above.
  await textarea.fill('/btw Quick side check');
  await page.locator('[data-web-shell-composer-submit]').tap();
  const btwContent = page.locator('[data-web-shell-btw-content]');
  await expect(btwContent).toBeVisible();

  await textarea.fill('long task at 240px');
  await page.locator('[data-web-shell-composer-submit]').tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  await textarea.evaluate((el) => el.blur());

  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  await expect(
    page.locator('[data-web-shell-collapsed-composer-stop]'),
  ).toHaveCount(0);
  await expect(expandButton).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-running-indicator]'),
  ).toBeVisible();

  const messageList = page.locator('[data-web-shell-message-list]');
  const scrollToBottom = page.getByRole('button', {
    name: 'Scroll to bottom',
    exact: true,
  });
  await expect
    .poll(async () => {
      await messageList.evaluate((el) => {
        el.dispatchEvent(new Event('touchstart', { bubbles: true }));
        el.scrollTop = 0;
        el.dispatchEvent(new Event('scroll'));
      });
      return scrollToBottom.isVisible();
    })
    .toBe(true);

  const expandBox = (await expandButton.boundingBox())!;
  const scrollBox = (await scrollToBottom.boundingBox())!;
  const btwCard = page.locator('[class*="btwPanel"] > *').first();
  await expect(btwCard).toBeVisible();
  const btwCardBox = (await btwCard.boundingBox())!;
  expect(boxesOverlap(expandBox, scrollBox)).toBe(false);
  expect(boxesOverlap(btwCardBox, scrollBox)).toBe(false);
  expect(scrollBox.y + scrollBox.height).toBeLessThanOrEqual(expandBox.y + 1);
  expect(btwCardBox.y + btwCardBox.height).toBeLessThanOrEqual(scrollBox.y + 1);

  // Hit-testing and tapping the center of Scroll to bottom must resolve to the
  // scroll button itself and must never fire /cancel.
  const centerHitLabel = await page.evaluate(
    ({ x, y }) => {
      const hit = document.elementFromPoint(x, y);
      return hit?.closest('button')?.getAttribute('aria-label') ?? null;
    },
    {
      x: scrollBox.x + scrollBox.width / 2,
      y: scrollBox.y + scrollBox.height / 2,
    },
  );
  expect(centerHitLabel).toBe('Scroll to bottom');

  await scrollToBottom.tap();
  expect(
    daemon.requests.some((request) => request.path.endsWith('/cancel')),
  ).toBe(false);
});

test('collapsed mobile composer auto-expands on SPA session switch and omits Hide input when empty @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    sessionId: 'sess-collapse-1',
    events: [
      userTextEvent('Earlier message', { id: 1 }),
      assistantTextEvent('Earlier reply', { id: 2 }),
      turnCompleteEvent('prompt-1', { id: 3 }),
    ],
    sessions: [
      {
        sessionId: 'sess-collapse-1',
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        displayName: 'First populated session',
        updatedAt: '2026-11-30T10:00:00Z',
        clientCount: 1,
      },
      {
        sessionId: 'sess-collapse-2',
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        displayName: 'Second populated session',
        updatedAt: '2026-11-30T09:00:00Z',
        clientCount: 0,
      },
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  await page.evaluate(() => {
    (window as unknown as Record<string, unknown>).__spaMarker = 'same-doc';
  });

  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-expand]'),
  ).toBeVisible();

  // First switch to another populated session in-app (non-empty -> non-empty):
  // the sessionId reset effect must auto-expand the composer and re-expose
  // Hide input (proving we are not in the empty-session guard).
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  await sidebar.getByText('Second populated session').first().tap();
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await page.locator(COMPOSER_TEXTAREA).evaluate((el) => el.blur());
  await expect(
    page.locator('[data-web-shell-mobile-collapse-composer]'),
  ).toBeVisible();

  // Next collapse again and switch to a fresh empty session: composer must
  // auto-expand and Hide input must stay omitted while empty.
  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-expand]'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await expect(sidebar).toBeVisible();
  await sidebar.getByRole('button', { name: 'New session' }).first().tap();
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await page.locator(COMPOSER_TEXTAREA).evaluate((el) => el.blur());
  await expect(
    page.locator('[data-web-shell-mobile-collapse-composer]'),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => (window as unknown as Record<string, unknown>).__spaMarker,
    ),
  ).toBe('same-doc');

  // Also verify F1 shape: a session WITH a sessionId but zero messages omits
  // Hide input and keeps the blurred slot-6 placeholder hidden.
  const emptyWithIdScenario = createWebShellDaemonScenario({
    sessionId: 'sess-empty-with-id',
    events: [],
  });
  const emptyDaemon = await installScenario(
    page,
    emptyWithIdScenario,
    testInfo,
  );
  await gotoSession(page, emptyWithIdScenario, emptyDaemon);
  await page.locator(COMPOSER_TEXTAREA).evaluate((el) => el.blur());
  await expect(
    page.locator('[data-web-shell-mobile-collapse-composer]'),
  ).toHaveCount(0);
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await expect(
    page.locator(
      '[data-web-shell-composer] button[aria-label="Hide keyboard"]',
    ),
  ).toHaveCSS('visibility', 'hidden');
});

test('collapsed mobile composer shows attachment draft dot, suspends during approval cards, and stays absent on desktop @smoke', async ({
  page,
  browser,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Inspect attachment handling', { id: 1 }),
      assistantTextEvent('Ready for attachments and approvals.', { id: 2 }),
      turnCompleteEvent('prompt-attach-1', { id: 3 }),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoSession(page, scenario, daemon);

  // Paste an image attachment with no text -> collapsing shows the draft dot
  // and unsent-draft label, and expanding preserves the image preview.
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await pasteFiles(textarea, ['draft-image.png']);
  await expect(
    page.locator('[data-web-shell-composer-images] img'),
  ).toHaveCount(1);
  await expect(textarea).toHaveValue('');
  await textarea.evaluate((el) => el.blur());

  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  await expect(expandButton).toBeVisible();
  await expect(expandButton).toHaveAttribute(
    'aria-label',
    'Show input (unsent draft)',
  );
  await expect(
    page.locator('[data-web-shell-collapsed-composer-draft-dot]'),
  ).toBeVisible();

  // Incoming approval card suspends the floating cluster without losing the
  // collapsed preference; resolving the approval restores collapsed mode.
  await daemon.sendEvent(
    permissionRequestEvent('perm-mobile-collapse-1', {
      id: 20,
      sessionId: scenario.sessionId,
    }),
  );
  const allowOption = page.getByRole('radio', {
    name: 'Yes, allow once',
    exact: true,
  });
  await expect(allowOption).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);

  await allowOption.tap();
  await daemon.sendEvent({
    id: 21,
    v: 1,
    type: 'permission_resolved',
    data: {
      requestId: 'perm-mobile-collapse-1',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();

  // Expanding restores the composer with the pasted image visible and intact.
  await expandButton.tap();
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-composer-images] img'),
  ).toBeVisible();

  // Desktop non-touch context must never show the collapse button or FAB.
  const desktopContext = await browser.newContext({
    baseURL: String(testInfo.project.use.baseURL),
    viewport: { width: 1280, height: 900 },
    hasTouch: false,
    isMobile: false,
  });
  try {
    const desktopPage = await desktopContext.newPage();
    const desktopDaemon = await installScenario(
      desktopPage,
      scenario,
      testInfo,
    );
    await gotoSession(desktopPage, scenario, desktopDaemon);
    await expect(
      desktopPage.locator('[data-web-shell-composer]'),
    ).toBeVisible();
    await expect(
      desktopPage.locator('[data-web-shell-mobile-collapse-composer]'),
    ).toHaveCount(0);
    await expect(
      desktopPage.locator('[data-web-shell-collapsed-composer-fab]'),
    ).toHaveCount(0);
  } finally {
    await desktopContext.close();
  }
});

test('shows approval mode and model labels on a dedicated row in narrow new-session viewports without affecting existing sessions @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () => new Promise(() => undefined),
      },
    });
  });

  const reasoningConfigOption = {
    id: 'reasoning_effort',
    name: 'Reasoning effort',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'none', name: 'Off' },
      { value: 'default', name: 'Default' },
      { value: 'high', name: 'High' },
    ],
    _meta: { 'qwenCode/reasoning': { defaultEffort: 'high' } },
  };
  const longModelId = 'qwen3.5-max-preview-thinking-2026-05-01';
  const scenario = createWebShellDaemonScenario({
    currentMode: 'yolo',
    currentModel: 'qwen3.5-plus',
    capabilities: {
      features: ['voice_transcribe', 'workspace_voice'],
    },
    voice: { enabled: true },
  });
  scenario.providers.providers[0]!.models = [
    {
      modelId: 'qwen3.5-plus',
      baseModelId: 'qwen3.5-plus',
      name: 'qwen3.5-plus',
      isCurrent: true,
      isRuntime: true,
      configOptions: [reasoningConfigOption],
    },
    {
      modelId: longModelId,
      baseModelId: longModelId,
      name: longModelId,
      isCurrent: false,
      isRuntime: true,
      configOptions: [reasoningConfigOption],
    },
  ];
  scenario.state.models = {
    currentModelId: 'qwen3.5-plus',
    availableModels: [
      {
        modelId: 'qwen3.5-plus',
        baseModelId: 'qwen3.5-plus',
        name: 'qwen3.5-plus',
      },
      {
        modelId: longModelId,
        baseModelId: longModelId,
        name: longModelId,
      },
    ],
  };

  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto('/?language=zh-CN');

  const controlsRow = page.locator('[data-web-shell-mobile-controls-row]');
  const modeButton = controlsRow.locator('[data-web-shell-mode-button]');
  const modelButton = controlsRow.locator('[data-web-shell-model-button]');
  const addButton = page.getByTestId('composer-add-menu-trigger');
  const sendButton = page.locator('[data-web-shell-composer-submit]');

  await expect(controlsRow).toBeVisible();
  await expect(page.locator('[data-web-shell-mode-button]')).toHaveCount(1);
  await expect(page.locator('[data-web-shell-model-button]')).toHaveCount(1);
  await expect(modeButton).toContainText('完全访问权限');
  await expect(modelButton).toContainText('qwen3.5-plus · 高');

  // The relocated approval-mode trigger must still be live, not just painted.
  // Opening/counting/Escape would stay green even if an engine-specific
  // pointer/blur dismissal swallowed the row tap, so complete a real selection
  // and assert the trigger label actually flips.
  // Focus the editor first: a touch press that blurs it collapses the keyboard
  // placeholder and shifts the row out from under the finger, so mouseup lands
  // on the toolbar and the click never reaches the trigger.
  await page.locator('[data-web-shell-composer] textarea').focus();
  await modeButton.tap();
  const modePopover = page.locator('[data-web-shell-mode-popover]');
  await expect(modePopover).toBeVisible();
  await expect
    .poll(() => modePopover.locator('button').count())
    .toBeGreaterThan(1);
  const labelBefore = (await modeButton.innerText()).trim();
  await modePopover
    .locator('button')
    .filter({ hasNotText: '完全访问权限' })
    .first()
    .tap();
  await expect(modePopover).toHaveCount(0);
  await expect(modeButton).not.toContainText('完全访问权限');
  expect((await modeButton.innerText()).trim()).not.toBe(labelBefore);
  // Restore the fixture's mode so the geometry and screenshot cells below keep
  // measuring the same shape.
  await modeButton.tap();
  await expect(modePopover).toBeVisible();
  await modePopover
    .locator('button')
    .filter({ hasText: '完全访问权限' })
    .first()
    .tap();
  await expect(modePopover).toHaveCount(0);
  await expect(modeButton).toContainText('完全访问权限');
  // The trigger must still reopen after a selection while the editor holds
  // focus — the row-specific dead-control shape found on a live daemon.
  await page.locator('[data-web-shell-composer] textarea').focus();
  await modeButton.tap();
  await expect(modePopover).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modePopover).toHaveCount(0);

  const measureGeometry = async () => {
    const [rowBox, modeBox, modelBox, addBox, sendBox] = await Promise.all([
      controlsRow.boundingBox(),
      modeButton.boundingBox(),
      modelButton.boundingBox(),
      addButton.boundingBox(),
      sendButton.boundingBox(),
    ]);
    const textMetrics = await controlsRow.evaluate((row) => {
      const modeText = row.querySelector<HTMLElement>(
        '[data-web-shell-mode-button] span:nth-of-type(2)',
      );
      const modelText = row.querySelector<HTMLElement>(
        '[data-web-shell-model-button] span:nth-of-type(2)',
      );
      const metric = (el: HTMLElement | null) =>
        el
          ? {
              width: el.getBoundingClientRect().width,
              clientWidth: el.clientWidth,
              scrollWidth: el.scrollWidth,
              display: getComputedStyle(el).display,
              textOverflow: getComputedStyle(el).textOverflow,
            }
          : null;
      return {
        rowClientWidth: row.clientWidth,
        rowScrollWidth: row.scrollWidth,
        pageScrollWidth: document.documentElement.scrollWidth,
        modeText: metric(modeText),
        modelText: metric(modelText),
      };
    });
    return { rowBox, modeBox, modelBox, addBox, sendBox, textMetrics };
  };

  const initial = await measureGeometry();
  expect(initial.modeBox!.height).toBeGreaterThanOrEqual(44);
  expect(initial.modelBox!.height).toBeGreaterThanOrEqual(44);
  expect(
    Math.abs(initial.modeBox!.y - initial.modelBox!.y),
  ).toBeLessThanOrEqual(1);
  // Controls row sits cleanly above the primary action row (+ / Voice / Send).
  expect(initial.rowBox!.y + initial.rowBox!.height).toBeLessThanOrEqual(
    initial.sendBox!.y + 1,
  );
  expect(initial.rowBox!.y + initial.rowBox!.height).toBeLessThanOrEqual(
    initial.addBox!.y + 1,
  );
  expect(initial.textMetrics.modeText!.width).toBeGreaterThan(0);
  expect(initial.textMetrics.modelText!.width).toBeGreaterThan(0);
  expect(initial.textMetrics.modeText!.display).toBe('block');
  expect(initial.textMetrics.modelText!.display).toBe('block');
  expect(initial.textMetrics.rowScrollWidth).toBeLessThanOrEqual(
    initial.textMetrics.rowClientWidth + 1,
  );
  expect(initial.textMetrics.pageScrollWidth).toBeLessThanOrEqual(390);

  const initialShot = testInfo.outputPath(
    'mobile-new-session-controls-row-390-zh.png',
  );
  await page.screenshot({ path: initialShot });
  await testInfo.attach('mobile-new-session-controls-row-390-zh', {
    path: initialShot,
    contentType: 'image/png',
  });

  // Switch to an ultra-long model name: approval mode stays intact while the
  // model label ellipsizes cleanly on the same single row.
  await modelButton.tap();
  const sheet = page.locator('[data-web-shell-model-sheet]');
  await expect(sheet).toBeVisible();
  const submenu = sheet.locator('[data-web-shell-model-submenu-trigger]');
  if (await submenu.count()) await submenu.tap();
  await sheet.locator(`[data-model-id="${longModelId}"]`).tap();
  const doneButton = sheet.locator('[data-web-shell-model-sheet-done]');
  if (await doneButton.isVisible()) await doneButton.tap();
  await expect(sheet).toHaveCount(0);
  await expect(modelButton).toContainText(longModelId);

  const withLongModel = await measureGeometry();
  expect(
    Math.abs(withLongModel.modeBox!.y - withLongModel.modelBox!.y),
  ).toBeLessThanOrEqual(1);
  expect(withLongModel.textMetrics.modeText!.scrollWidth).toBeLessThanOrEqual(
    withLongModel.textMetrics.modeText!.clientWidth + 1,
  );
  expect(withLongModel.textMetrics.modelText!.textOverflow).toBe('ellipsis');
  expect(withLongModel.textMetrics.modelText!.scrollWidth).toBeGreaterThan(
    withLongModel.textMetrics.modelText!.clientWidth,
  );
  expect(withLongModel.textMetrics.rowScrollWidth).toBeLessThanOrEqual(
    withLongModel.textMetrics.rowClientWidth + 1,
  );
  expect(withLongModel.textMetrics.pageScrollWidth).toBeLessThanOrEqual(390);

  const longShot = testInfo.outputPath(
    'mobile-new-session-controls-row-390-long.png',
  );
  await page.screenshot({ path: longShot });
  await testInfo.attach('mobile-new-session-controls-row-390-long', {
    path: longShot,
    contentType: 'image/png',
  });

  // Narrowest iPhone SE width (375px) still keeps both controls legible on one
  // row with no horizontal page overflow.
  await page.setViewportSize({ width: 375, height: 667 });
  const se = await measureGeometry();
  expect(Math.abs(se.modeBox!.y - se.modelBox!.y)).toBeLessThanOrEqual(1);
  expect(se.textMetrics.modeText!.width).toBeGreaterThan(0);
  expect(se.textMetrics.modelText!.width).toBeGreaterThan(0);
  expect(se.textMetrics.pageScrollWidth).toBeLessThanOrEqual(375);

  // Rotating across the 420px boundary collapses/restores the dedicated row
  // while preserving focus on the active mode or model trigger (and textarea).
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(controlsRow).toBeVisible();
  await modeButton.focus();
  await expect(modeButton).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(controlsRow).toHaveCount(0);
  await expect(page.locator('[data-web-shell-mode-button]')).toBeVisible();
  await expect(page.locator('[data-web-shell-mode-button]')).toBeFocused();
  await expect(page.locator('[data-web-shell-model-button]')).toBeVisible();
  // Label rendering in the wide tier stays space-dependent (the pre-existing
  // measurement/hysteresis path): measured at 844x390 the toolbar legitimately
  // collapses to compact triggers, so only presence and focus are pinned here.

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(controlsRow).toBeVisible();
  await expect(modeButton).toBeFocused();

  await modelButton.focus();
  await expect(modelButton).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(controlsRow).toHaveCount(0);
  await expect(page.locator('[data-web-shell-model-button]')).toBeFocused();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(controlsRow).toBeVisible();
  const textarea = page.locator('[data-web-shell-composer] textarea');
  await textarea.focus();
  await expect(textarea).toBeFocused();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(controlsRow).toHaveCount(0);
  await expect(textarea).toBeFocused();

  // Blurring a focused trigger to body before rotating must NOT steal focus
  // back to the trigger on the subsequent tier change.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(controlsRow).toBeVisible();
  await modeButton.focus();
  await expect(modeButton).toBeFocused();
  await modeButton.blur();
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(controlsRow).toHaveCount(0);
  // Assert where focus actually landed: `not.toBeFocused()` alone would also
  // pass if the restore had stolen focus onto the model trigger.
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.tagName))
    .toBe('BODY');

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(controlsRow).toBeVisible();

  // Existing session view must keep its single-row toolbar unchanged.
  await gotoSession(page, scenario, daemon);
  await expect(controlsRow).toHaveCount(0);
  await expect(page.locator('[data-web-shell-mode-button]')).toBeVisible();
  await expect(page.locator('[data-web-shell-model-button]')).toBeVisible();
});

test('keeps the new-session controls row at its 44px touch floor with a tall draft and attachments @smoke', async ({
  page,
}) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const scenario = createWebShellDaemonScenario({
    currentMode: 'yolo',
    currentModel: 'qwen3.5-plus',
  });
  await installMockDaemon(page, scenario);
  // The layout harness seeds 18 attachment tags, which is what binds the 96px
  // strip cap this row's vertical budget depends on.
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&customFooter=true',
  );
  const controlsRow = page.locator('[data-web-shell-mobile-controls-row]');
  await expect(controlsRow).toBeVisible();
  const strip = page.locator('[data-web-shell-composer-attachments]');
  await expect(strip).toBeVisible();
  await expect
    .poll(() => strip.locator('[data-web-shell-composer-tag]').count())
    .toBeGreaterThan(0);
  await page
    .locator('[data-web-shell-composer] textarea')
    .fill('draft line\n'.repeat(40));
  // The row's vertical budget depends on this cap; the strip is floored at
  // 56px, so assert the range rather than one exact height.
  const stripBox = await strip.boundingBox();
  expect(stripBox!.height).toBeGreaterThanOrEqual(56);
  expect(stripBox!.height).toBeLessThanOrEqual(96);

  const geometry = await controlsRow.evaluate((row) => {
    const rowRect = row.getBoundingClientRect();
    const triggers = Array.from(
      row.querySelectorAll<HTMLElement>(
        '[data-web-shell-mode-button], [data-web-shell-model-button]',
      ),
    );
    return {
      rowHeight: rowRect.height,
      pageScrollWidth: document.documentElement.scrollWidth,
      rowScrollWidth: row.scrollWidth,
      rowClientWidth: row.clientWidth,
      triggers: triggers.map((trigger) => {
        const rect = trigger.getBoundingClientRect();
        return {
          height: rect.height,
          clipped:
            rect.top < rowRect.top - 0.5 ||
            rect.bottom > rowRect.bottom + 0.5 ||
            rect.left < rowRect.left - 0.5 ||
            rect.right > rowRect.right + 0.5,
        };
      }),
    };
  });
  expect(geometry.triggers.length).toBe(2);
  expect(geometry.rowHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.rowScrollWidth).toBeLessThanOrEqual(
    geometry.rowClientWidth + 1,
  );
  for (const trigger of geometry.triggers) {
    expect(trigger.height).toBeGreaterThanOrEqual(44);
    expect(trigger.clipped).toBe(false);
  }
  expect(geometry.pageScrollWidth).toBeLessThanOrEqual(375);
});

async function installFakeAudioCapture(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const createdDuringClick: number[] = [];
    const resumedDuringClick: number[] = [];
    let inClick = false;
    window.addEventListener(
      'click',
      () => {
        inClick = true;
      },
      true,
    );
    window.addEventListener(
      'click',
      () => {
        inClick = false;
      },
      false,
    );
    (
      window as unknown as {
        __audioContextsCreatedInClick: number[];
        __audioContextsResumedInClick: number[];
      }
    ).__audioContextsCreatedInClick = createdDuringClick;
    (
      window as unknown as {
        __audioContextsResumedInClick: number[];
      }
    ).__audioContextsResumedInClick = resumedDuringClick;

    class FakeAudioContext {
      sampleRate: number;
      state: AudioContextState = 'suspended';
      destination = {};
      currentTime = 0;
      constructor(options?: AudioContextOptions) {
        this.sampleRate = options?.sampleRate ?? 16_000;
        if (inClick) {
          createdDuringClick.push(this.sampleRate);
        }
      }
      resume() {
        this.state = 'running';
        if (inClick) {
          resumedDuringClick.push(this.sampleRate);
        }
        return Promise.resolve();
      }
      close() {
        this.state = 'closed';
        return Promise.resolve();
      }
      createMediaStreamSource() {
        return { connect() {}, disconnect() {} };
      }
      createScriptProcessor() {
        return { connect() {}, disconnect() {}, onaudioprocess: null };
      }
      createGain() {
        return { gain: { value: 0 }, connect() {}, disconnect() {} };
      }
      createBuffer(_channels: number, length: number, sampleRate: number) {
        return {
          duration: length / sampleRate,
          getChannelData: () => new Float32Array(length),
        };
      }
      createBufferSource() {
        return {
          buffer: null,
          connect() {},
          disconnect() {},
          start() {},
          stop() {},
          onended: null,
        };
      }
    }

    Object.defineProperty(window, 'AudioContext', {
      configurable: true,
      value: FakeAudioContext,
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: () =>
          Promise.resolve({
            getTracks: () => [{ stop() {} }],
            getAudioTracks: () => [{ stop() {} }],
          }),
      },
    });
  });
}

test('collapsed mobile composer surfaces voice dictation and active Live Voice capsule with zero overlap at 320px and 240px @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFakeAudioCapture(page);

  const streamingLongText =
    'Please check the collapsed composer diff on line 42, verify that long dictated sentences wrap cleanly onto multiple lines without ellipsis truncation, and confirm the send button stays reachable. Also double-check the scroll container auto-scrolls to the newest words when a multi-paragraph voice prompt exceeds the preview height on mobile screens so the tail remains visible before sending.';
  const batchReviewText =
    'Batch transcript ready to review in place before sending, editing, or discarding without expanding the full input box.';
  const editReviewText = 'Review in full composer before sending';

  let voiceTurn = 0;
  await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
    const turn = ++voiceTurn;
    ws.send(JSON.stringify({ type: 'ready' }));
    if (turn === 1) {
      ws.send(
        JSON.stringify({
          type: 'interim',
          text: streamingLongText,
        }),
      );
    }
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      if (message.includes('"stop"')) {
        const finalText =
          turn === 1
            ? streamingLongText
            : turn === 2
              ? batchReviewText
              : editReviewText;
        ws.send(JSON.stringify({ type: 'final', text: finalText }));
        ws.close();
      }
    });
  });

  const historyEvents = Array.from({ length: 14 }, (_, index) => [
    userTextEvent(`Voice history prompt ${index + 1}`, { id: index * 3 + 1 }),
    assistantTextEvent(
      `Voice history answer ${index + 1} with enough vertical prose to make the mobile transcript scrollable while collapsed.`,
      { id: index * 3 + 2 },
    ),
    turnCompleteEvent(`prompt-voice-${index + 1}`, { id: index * 3 + 3 }),
  ]).flat();

  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'voice_transcribe',
        'workspace_voice',
        'realtime_voice',
        'realtime_voice_web',
      ],
    },
    voice: { enabled: true, mode: 'tap' },
    events: historyEvents,
  });
  const daemon = await installScenario(page, scenario, testInfo);

  let liveStatus: Record<string, unknown> = {
    v: 1,
    available: true,
    state: 'idle',
    shortcut: '',
    inputMuted: false,
    host: { kind: 'native' },
    requirements: { host: 'ready', provider: 'ready' },
  };
  const muteBodies: Array<Record<string, unknown>> = [];
  await page.route('**/live/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/live/status') {
      await route.fulfill({ json: liveStatus });
      return;
    }
    if (url.pathname === '/live/new' || url.pathname === '/live/start') {
      liveStatus = { ...liveStatus, state: 'speaking', inputMuted: false };
      await route.fulfill({ json: liveStatus });
      return;
    }
    if (url.pathname === '/live/mute') {
      const body = JSON.parse(route.request().postData() ?? '{}') as Record<
        string,
        unknown
      >;
      muteBodies.push(body);
      liveStatus = { ...liveStatus, ...body };
      await route.fulfill({ json: liveStatus });
      return;
    }
    if (url.pathname === '/live/stop') {
      liveStatus = { ...liveStatus, state: 'idle', inputMuted: false };
      await route.fulfill({ json: liveStatus });
      return;
    }
    await route.fallback();
  });

  await gotoSession(page, scenario, daemon);

  // Wait for both voice and live probes before collapsing.
  await expect(
    page.getByRole('button', { name: 'Start voice dictation' }),
  ).toBeVisible();
  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();

  const bar = page.locator('[data-web-shell-collapsed-composer-fab]');
  const liveTrigger = page.locator('[data-web-shell-collapsed-live-trigger]');
  const voiceTrigger = page.locator('[data-web-shell-collapsed-voice-trigger]');
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );

  await expect(bar).toHaveAttribute('data-collapsed-multi-slot', 'true');
  await expect(liveTrigger).toBeVisible();
  await expect(voiceTrigger).toBeVisible();
  await expect(expandButton).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-stop]'),
  ).toHaveCount(0);
  await expect(bar.locator('[data-live-hangup]')).toHaveCount(0);

  for (const control of [liveTrigger, voiceTrigger, expandButton]) {
    const box = (await control.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({
    path: testInfo.outputPath('collapsed-capsule-390-idle.png'),
  });

  // 1) Streaming collapsed Direct Send: tap voice -> multi-line interim card +
  //    recording pill + direct send render in place while hiding inactive Live
  //    trigger, and tapping Send submits while staying collapsed.
  await voiceTrigger.tap();
  const voicePill = page.locator('[data-web-shell-collapsed-voice-pill]');
  const directSend = page.locator('[data-web-shell-collapsed-voice-send]');
  const interimCard = page.locator('[data-web-shell-collapsed-voice-interim]');
  await expect(voicePill).toBeVisible();
  await expect(directSend).toBeVisible();
  await expect(interimCard).toBeVisible();
  await expect(interimCard).toContainText(streamingLongText);
  const interimBox = (await interimCard.boundingBox())!;
  expect(interimBox.height).toBeGreaterThan(44);
  expect(interimBox.x).toBeGreaterThanOrEqual(15);
  expect(interimBox.x + interimBox.width).toBeLessThanOrEqual(390 - 15);
  // Overflowing streaming preview must auto-scroll to the newest spoken words (pins M6).
  const interimScroll = await interimCard.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
    scrollTop: el.scrollTop,
  }));
  expect(interimScroll.scrollHeight).toBeGreaterThan(
    interimScroll.clientHeight,
  );
  expect(interimScroll.scrollTop).toBeGreaterThan(0);
  expect(
    interimScroll.scrollTop + interimScroll.clientHeight,
  ).toBeGreaterThanOrEqual(interimScroll.scrollHeight - 2);
  await expect(liveTrigger).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.screenshot({
    path: testInfo.outputPath('collapsed-capsule-390-recording.png'),
  });

  await directSend.tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain(
    'verify that long dictated sentences wrap cleanly',
  );
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();

  const sentMeta = (
    daemon.promptRequests()[0]?.body as { _meta?: { promptId?: string } }
  )?._meta;
  await daemon.sendEvent(
    turnCompleteEvent(sentMeta?.promptId ?? 'prompt-e2e', { id: 100 }),
  );
  await expect(
    page.locator('[data-web-shell-collapsed-composer-running-indicator]'),
  ).toHaveCount(0);

  // 2) Non-streaming / batch ASR review card: no interim arrives so Direct Send
  //    stays hidden during recording (no blind send); stopping opens the in-place
  //    review card with full multi-line text and Discard / Edit / Send actions.
  await voiceTrigger.tap();
  await expect(voicePill).toBeVisible();
  await expect(directSend).toHaveCount(0);
  await voicePill.tap();

  const reviewCard = page.locator('[data-web-shell-collapsed-voice-review]');
  const reviewText = page.locator(
    '[data-web-shell-collapsed-voice-review-text]',
  );
  const reviewSend = page.locator(
    '[data-web-shell-collapsed-voice-review-send]',
  );
  const reviewEdit = page.locator('[data-web-shell-collapsed-voice-edit]');
  const reviewDiscard = page.locator(
    '[data-web-shell-collapsed-voice-discard]',
  );
  await expect(reviewCard).toBeVisible();
  await expect(reviewText).toHaveText(batchReviewText);
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  const reviewBox = (await reviewCard.boundingBox())!;
  expect(reviewBox.height).toBeGreaterThan(80);
  expect(reviewBox.x).toBeGreaterThanOrEqual(15);
  expect(reviewBox.x + reviewBox.width).toBeLessThanOrEqual(390 - 15);
  for (const action of [reviewDiscard, reviewEdit, reviewSend]) {
    await expect(action).toBeVisible();
    const box = (await action.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
  }
  await page.screenshot({
    path: testInfo.outputPath('collapsed-capsule-390-review.png'),
  });

  // Verify RTL alignment on the Web Shell root stays strictly inside the
  // viewport with zero horizontal overflow.
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'rtl');
  });
  const rtlReviewBox = (await reviewCard.boundingBox())!;
  expect(rtlReviewBox.x).toBeGreaterThanOrEqual(15);
  expect(rtlReviewBox.x + rtlReviewBox.width).toBeLessThanOrEqual(390 - 15);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    390,
  );
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'ltr');
  });

  // Tap Send on the review card -> submits directly and stays collapsed.
  await reviewSend.tap();
  await expect(reviewCard).toHaveCount(0);
  await expect.poll(() => daemon.promptRequests().length).toBe(2);
  expect(JSON.stringify(daemon.promptRequests()[1]?.body)).toContain(
    batchReviewText,
  );
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  const sentMeta2 = (
    daemon.promptRequests()[1]?.body as { _meta?: { promptId?: string } }
  )?._meta;
  await daemon.sendEvent(
    turnCompleteEvent(sentMeta2?.promptId ?? 'prompt-e2e', { id: 101 }),
  );
  await expect(
    page.locator('[data-web-shell-collapsed-composer-running-indicator]'),
  ).toHaveCount(0);

  // 3) Review card -> Edit: inserts transcript and expands composer without
  //    focusing the textarea (no forced iOS keyboard popup).
  await voiceTrigger.tap();
  await expect(voicePill).toBeVisible();
  await voicePill.tap();
  await expect(reviewCard).toBeVisible();
  await expect(reviewText).toHaveText(editReviewText);
  await reviewEdit.tap();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(textarea).toHaveValue(`${editReviewText} `);
  await expect(textarea).not.toBeFocused();

  // Clear draft and re-collapse to verify active Live Voice capsule.
  await textarea.fill('');
  await textarea.evaluate((el) => el.blur());
  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  await expect(liveTrigger).toBeVisible();

  // Start Live call from collapsed trigger, then close dialog to read transcript.
  await liveTrigger.tap();
  await expect(page.locator('[data-live-hangup]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-live-hangup]')).toHaveCount(0);
  await expect(page.locator('[data-slot="dialog-overlay"]')).toHaveCount(0);

  const liveActiveGroup = page.locator(
    '[data-web-shell-collapsed-live-active]',
  );
  const liveMute = page.locator('[data-web-shell-collapsed-live-mute]');
  await expect(liveActiveGroup).toBeVisible();
  await expect(voiceTrigger).toBeHidden();
  await expect(liveTrigger).toHaveAttribute('data-active', 'true');
  await expect(liveTrigger).toHaveAttribute('data-state', 'speaking');
  await expect(liveMute).toHaveAttribute('aria-pressed', 'false');
  await expect(liveMute).toBeEnabled();
  await expect(bar.locator('[data-live-hangup]')).toHaveCount(0);

  await liveMute.tap();
  await expect.poll(() => muteBodies.length).toBe(1);
  expect(muteBodies[0]).toEqual({ inputMuted: true });
  await expect(liveMute).toHaveAttribute('aria-pressed', 'true');

  // Verify zero overlap with scroll-to-bottom and zero horizontal overflow at
  // both 320px and 240px portrait widths.
  const messageList = page.locator('[data-web-shell-message-list]');
  const scrollToBottom = page.getByRole('button', {
    name: 'Scroll to bottom',
    exact: true,
  });

  for (const width of [320, 240] as const) {
    await page.setViewportSize({ width, height: 844 });
    await expect
      .poll(async () => {
        await messageList.evaluate((el) => {
          el.dispatchEvent(new Event('touchstart', { bubbles: true }));
          el.scrollTop = 0;
          el.dispatchEvent(new Event('scroll'));
        });
        return scrollToBottom.isVisible();
      })
      .toBe(true);
    const barBox = (await bar.boundingBox())!;
    const scrollBox = (await scrollToBottom.boundingBox())!;
    expect(boxesOverlap(barBox, scrollBox)).toBe(false);
    expect(scrollBox.y + scrollBox.height).toBeLessThanOrEqual(barBox.y + 1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    await page.screenshot({
      path: testInfo.outputPath(`collapsed-capsule-${width}-live-active.png`),
    });
  }

  // Tapping the active Live status trigger opens the dialog with Hangup inside.
  await liveTrigger.tap();
  await expect(page.locator('[data-live-hangup]')).toBeVisible();
});

test('collapsed Live trigger and mobile AddMenu construct browser AudioContext synchronously inside tap gesture @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await installFakeAudioCapture(page);

  await page.routeWebSocket(/\/live\/web(?:\?|$)/, (ws) => {
    ws.onMessage(() => {});
  });

  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: ['realtime_voice', 'realtime_voice_web'],
    },
    events: [
      userTextEvent('Hello Live', { id: 1 }),
      assistantTextEvent('Ready to talk.', { id: 2 }),
      turnCompleteEvent('prompt-live-sync', { id: 3 }),
    ],
  });
  const daemon = await installScenario(page, scenario, testInfo);
  await page.route('**/live/status', async (route) => {
    await route.fulfill({
      json: {
        v: 1,
        available: false,
        state: 'unavailable',
        shortcut: '',
        blocker: 'host_missing',
        requirements: { host: 'missing', provider: 'ready' },
      },
    });
  });

  await gotoSession(page, scenario, daemon);

  // 1) Collapsed Live trigger connects and resumes both AudioContexts synchronously inside the click gesture.
  await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
  const collapsedLive = page.locator('[data-web-shell-collapsed-live-trigger]');
  await expect(collapsedLive).toBeVisible();
  await collapsedLive.tap();
  const collapsedAudio = await page.evaluate(() => {
    const w = window as unknown as {
      __audioContextsCreatedInClick: number[];
      __audioContextsResumedInClick: number[];
    };
    return {
      created: w.__audioContextsCreatedInClick.slice(),
      resumed: w.__audioContextsResumedInClick.slice(),
    };
  });
  expect(collapsedAudio.created).toEqual([16_000, 24_000]);
  expect(collapsedAudio.resumed).toEqual([16_000, 24_000]);

  // Close dialog, expand composer, clear log, and verify AddMenu Live row
  // ALSO connects and resumes synchronously inside the tap gesture before drawer close.
  await page.keyboard.press('Escape');
  await page.locator('[data-web-shell-collapsed-composer-expand]').tap();
  await page.evaluate(() => {
    const w = window as unknown as {
      __audioContextsCreatedInClick: number[];
      __audioContextsResumedInClick: number[];
    };
    w.__audioContextsCreatedInClick.length = 0;
    w.__audioContextsResumedInClick.length = 0;
  });

  await page.getByTestId('composer-add-menu-trigger').tap();
  const liveRow = page.getByRole('button', { name: 'Open Live Voice' });
  await expect(liveRow).toBeVisible();
  await liveRow.tap();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const w = window as unknown as {
          __audioContextsCreatedInClick: number[];
          __audioContextsResumedInClick: number[];
        };
        return {
          created: w.__audioContextsCreatedInClick.slice(),
          resumed: w.__audioContextsResumedInClick.slice(),
        };
      }),
    )
    .toEqual({ created: [16_000, 24_000], resumed: [16_000, 24_000] });
});

test('defaultMobileComposerCollapsed opens populated mobile sessions collapsed, keeps empty and simple views expanded, and reapplies across session switches @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const populatedEvents = [
    userTextEvent(
      'Can you summarize how defaultMobileComposerCollapsed works on mobile touch sessions?',
      { id: 1 },
    ),
    assistantTextEvent(
      [
        'Here is how `defaultMobileComposerCollapsed` behaves on mobile touch browsers:',
        '',
        '1. **Populated sessions**: Opens directly in the collapsed reading state (bottom-right expand button) on first paint without flashing the 3-row touch composer.',
        '2. **Empty / new chats**: Keeps the composer expanded so you can immediately type your first prompt.',
        '3. **Session navigation**: Re-applies the collapsed default when switching into another populated session via the sidebar, and expands when opening a new chat or running `/clear`.',
        '4. **Safety guards**: Preserves auto-expand for blocking alerts, approval overlays, queued prompt edits, and desktop / `simple` views.',
        '',
        '```tsx',
        '<WebShellWithProviders',
        '  baseUrl={daemonUrl}',
        '  defaultMobileComposerCollapsed',
        '/>',
        '```',
      ].join('\n'),
      { id: 2 },
    ),
    turnCompleteEvent('prompt-default-collapsed-1', { id: 3 }),
  ];

  // Baseline (defaultMobileComposerCollapsed omitted) starts expanded.
  const expandedScenario = createWebShellDaemonScenario({
    sessionId: 'sess-default-expanded',
    events: populatedEvents,
  });
  const expandedDaemon = await installScenario(
    page,
    expandedScenario,
    testInfo,
  );
  await page.goto(
    `/e2e/composer-layout-harness.html?sidebar=true&tags=false&sessionId=${expandedScenario.sessionId}`,
  );
  await completeReplay(page, expandedDaemon, expandedScenario.sessionId);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  const expandedMessageListHeight = (await page
    .locator('[data-web-shell-message-list]')
    .boundingBox())!.height;
  await page.screenshot({
    path: testInfo.outputPath('default-expanded-populated.png'),
  });

  // Opt-in defaultMobileComposerCollapsed=true starts directly collapsed on a
  // populated touch session, reclaiming reading height, and reapplies when
  // navigating to another populated session via sidebar.
  const collapsedScenario = createWebShellDaemonScenario({
    sessionId: 'sess-default-collapsed-1',
    events: populatedEvents,
    sessions: [
      {
        sessionId: 'sess-default-collapsed-1',
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        displayName: 'First populated session',
        updatedAt: '2026-12-10T10:00:00Z',
        clientCount: 1,
      },
      {
        sessionId: 'sess-default-collapsed-2',
        workspaceCwd: '/tmp/qwen-web-shell-e2e',
        displayName: 'Second populated session',
        updatedAt: '2026-12-10T09:00:00Z',
        clientCount: 0,
      },
    ],
  });
  const collapsedDaemon = await installScenario(
    page,
    collapsedScenario,
    testInfo,
  );
  // Gate the initial /load response so we prove first-paint collapsed
  // rendering *during* async transcript load (zero expand->collapse flicker).
  let markInitialLoadSeen!: () => void;
  const initialLoadSeen = new Promise<void>((resolve) => {
    markInitialLoadSeen = resolve;
  });
  let releaseInitialLoad!: () => void;
  const initialLoadGate = new Promise<void>((resolve) => {
    releaseInitialLoad = resolve;
  });
  await page.route(
    `**/session/${collapsedScenario.sessionId}/load`,
    async (route) => {
      markInitialLoadSeen();
      await initialLoadGate;
      await route.fallback();
    },
    { times: 1 },
  );
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  await page.goto(
    `/e2e/composer-layout-harness.html?defaultMobileComposerCollapsed=true&sidebar=true&tags=false&sessionId=${collapsedScenario.sessionId}`,
  );
  await initialLoadSeen;
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  releaseInitialLoad();
  await completeReplay(page, collapsedDaemon, collapsedScenario.sessionId);

  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  const collapsedMessageListHeight = (await page
    .locator('[data-web-shell-message-list]')
    .boundingBox())!.height;
  expect(
    collapsedMessageListHeight - expandedMessageListHeight,
  ).toBeGreaterThan(120);
  await page.screenshot({
    path: testInfo.outputPath('default-collapsed-populated.png'),
  });

  // Tapping Expand restores the full composer without pulling focus.
  await expandButton.tap();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(textarea).not.toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath('default-collapsed-expanded-on-tap.png'),
  });

  // Switching to another populated session via sidebar reapplies collapsed default.
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  await sidebar.getByText('Second populated session').first().tap();
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();

  // Switching to a fresh empty session expands the composer.
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await expect(sidebar).toBeVisible();
  await sidebar.getByRole('button', { name: 'New session' }).first().tap();
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .getByText('Welcome to')
        .evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  await page.screenshot({
    path: testInfo.outputPath('default-collapsed-empty-session.png'),
  });

  // Empty welcome view with defaultMobileComposerCollapsed=true starts expanded.
  const emptyScenario = createWebShellDaemonScenario({ events: [] });
  const emptyDaemon = await installScenario(page, emptyScenario, testInfo);
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&defaultMobileComposerCollapsed=true&tags=false',
  );
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);

  // Existing session whose transcript loads empty settles into expanded once
  // replay completes.
  await page.goto(
    `/e2e/composer-layout-harness.html?defaultMobileComposerCollapsed=true&tags=false&sessionId=${emptyScenario.sessionId}`,
  );
  await completeReplay(page, emptyDaemon, emptyScenario.sessionId);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);

  // composerVariant=simple ignores defaultMobileComposerCollapsed=true.
  const simpleScenario = createWebShellDaemonScenario({
    sessionId: 'sess-default-collapsed-simple',
    events: populatedEvents,
  });
  const simpleDaemon = await installScenario(page, simpleScenario, testInfo);
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=simple&defaultMobileComposerCollapsed=true&tags=false&sessionId=${simpleScenario.sessionId}`,
  );
  await completeReplay(page, simpleDaemon, simpleScenario.sessionId);
  await expect(
    page.locator('[data-web-shell-composer-variant="simple"]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
});

test('defaultMobileComposerCollapsed="always" starts empty/welcome views collapsed with bottom-right FAB anchored cleanly in standalone and custom-footer layouts @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const emptyScenario = createWebShellDaemonScenario({ events: [] });
  await installScenario(page, emptyScenario, testInfo);

  // 1) Standalone empty welcome view opens collapsed with FAB anchored to the
  //    bottom-right corner (not floating over the centered welcome heading).
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyChat=true&sidebar=true&defaultMobileComposerCollapsed=always&tags=false',
  );
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  await expect
    .poll(() =>
      page
        .getByText('Welcome to')
        .evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  const standaloneExpandBox = (await expandButton.boundingBox())!;
  const headingBox = (await page.getByText('Welcome to').boundingBox())!;
  expect(standaloneExpandBox.y).toBeGreaterThan(700);
  expect(
    standaloneExpandBox.y + standaloneExpandBox.height,
  ).toBeLessThanOrEqual(844);
  expect(boxesOverlap(standaloneExpandBox, headingBox)).toBe(false);
  await page.screenshot({
    path: testInfo.outputPath(
      'default-always-welcome-standalone-collapsed.png',
    ),
  });

  // Tapping Expand restores the composer on welcome without focusing textarea,
  // and slot-6 Hide input re-collapses cleanly.
  await expandButton.tap();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(textarea).not.toBeFocused();
  const collapseButton = page.locator(
    '[data-web-shell-mobile-collapse-composer]',
  );
  await expect(collapseButton).toBeVisible();
  await collapseButton.tap();
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();

  // 2) Embedded mobile welcome layout (mobileWelcomeFooterMiddle + customFooter
  //    + bottomStatusItems): FAB stays inside viewport right above customFooter
  //    and below bottomStatusItems, with zero overlap.
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&customFooter=true&defaultMobileComposerCollapsed=always&tags=false',
  );
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  const welcomeHeader = page.locator('[data-e2e-mobile-welcome-header]');
  const welcomeFooter = page.locator(
    '[data-e2e-mobile-welcome-footer]:visible',
  );
  const customFooter = page.locator('[data-e2e-custom-footer]');
  const bottomStatus = page.getByText('Bottom status item');
  await expect(welcomeHeader).toBeVisible();
  await expect(welcomeFooter).toBeVisible();
  await expect(customFooter).toBeVisible();
  await expect(bottomStatus).toBeVisible();
  await expect
    .poll(() =>
      expandButton.evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  const rectOf = (locator: ReturnType<typeof page.locator>) =>
    locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    });
  const welcomeHeaderBox = await rectOf(welcomeHeader);
  const welcomeFooterBox = await rectOf(welcomeFooter);
  const customFooterBox = await rectOf(customFooter);
  const bottomStatusBox = await rectOf(bottomStatus);
  const embeddedExpandBox = await rectOf(expandButton);
  for (const box of [
    welcomeHeaderBox,
    welcomeFooterBox,
    customFooterBox,
    bottomStatusBox,
    embeddedExpandBox,
  ]) {
    expect(box.width).toBeGreaterThan(0);
    expect(box.height).toBeGreaterThan(0);
  }
  expect(embeddedExpandBox.y).toBeGreaterThan(600);
  expect(embeddedExpandBox.y + embeddedExpandBox.height).toBeLessThanOrEqual(
    customFooterBox.y + 1,
  );
  expect(bottomStatusBox.y + bottomStatusBox.height).toBeLessThanOrEqual(
    embeddedExpandBox.y + 1,
  );
  expect(boxesOverlap(embeddedExpandBox, welcomeHeaderBox)).toBe(false);
  expect(boxesOverlap(embeddedExpandBox, welcomeFooterBox)).toBe(false);
  expect(boxesOverlap(embeddedExpandBox, customFooterBox)).toBe(false);
  expect(boxesOverlap(embeddedExpandBox, bottomStatusBox)).toBe(false);
  await page.screenshot({
    path: testInfo.outputPath('default-always-welcome-collapsed.png'),
  });

  // 3) Card-rich welcome showcase (modeled after embedded host scenario cards):
  //    compare expanded welcome (`true`) vs collapsed welcome (`'always'`) and
  //    verify zero overlap between the card deck and the bottom-right FAB.
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&welcomeShowcase=true&defaultMobileComposerCollapsed=true&sidebar=true&tags=false',
  );
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(welcomeFooter).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('default-always-welcome-cards-expanded.png'),
  });

  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&welcomeShowcase=true&defaultMobileComposerCollapsed=always&sidebar=true&tags=false',
  );
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  await expect(welcomeHeader).toBeVisible();
  await expect(welcomeFooter).toBeVisible();
  await expect
    .poll(() =>
      expandButton.evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  const showcaseHeaderBox = await rectOf(welcomeHeader);
  const showcaseFooterBox = await rectOf(welcomeFooter);
  const showcaseExpandBox = await rectOf(expandButton);
  const floatingMenuBox = await rectOf(
    page.locator('button[class*="hamburgerButtonFloating"]'),
  );
  expect(boxesOverlap(showcaseExpandBox, showcaseHeaderBox)).toBe(false);
  expect(boxesOverlap(showcaseExpandBox, showcaseFooterBox)).toBe(false);
  expect(boxesOverlap(floatingMenuBox, showcaseHeaderBox)).toBe(false);
  expect(
    showcaseFooterBox.y - (showcaseHeaderBox.y + showcaseHeaderBox.height),
  ).toBeLessThan(36);
  await page.screenshot({
    path: testInfo.outputPath('default-always-welcome-cards-collapsed.png'),
  });
});
