/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Touch follow-up suggestion acceptance. Runs under the `mobile-chromium`
// (Pixel 7) project, and — apart from the CDP-IME and 50k-timing cases — under
// `mobile-webkit`, which selects `*.mobile.spec.ts` via its `@smoke` grep.
// The composer is the
// plain-textarea backend: the suggestion renders as a single tappable chip
// bar above the input in every variant — its content is its label, and the
// editing row carries no follow-up-specific key. Tapping the chip fills the
// textarea without submitting, matching desktop Tab. Send uses only the draft.

import {
  expect,
  isIosMobileProject,
  test,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';
const COMPOSER_SUBMIT = '[data-web-shell-composer-submit]';
const FOLLOWUP_BAR = '[data-web-shell-mobile-followup]';
const FOLLOWUP_ACCEPT = '[data-web-shell-mobile-followup-accept]';
const FOLLOWUP_DISMISS = '[data-web-shell-mobile-followup-dismiss]';
const SUGGESTION = 'run the tests';
const ZH_SUGGESTION = '运行测试';

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoHarness(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
  composerVariant: 'simple' | 'default',
  language?: 'zh-CN',
): Promise<void> {
  const languageQuery = language ? `&language=${language}` : '';
  await page.goto(
    `/e2e/composer-layout-harness.html?composerVariant=${composerVariant}&tags=false&sessionId=${scenario.sessionId}${languageQuery}`,
  );
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}

async function pushSuggestion(
  daemon: MockDaemonController,
  sessionId: string,
  suggestion: string = SUGGESTION,
): Promise<void> {
  await daemon.sendEvent({
    v: 1,
    type: 'followup_suggestion',
    data: {
      sessionId,
      suggestion,
      promptId: `${sessionId}########1`,
    },
  });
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

test.describe('desktop single suggestion', () => {
  test.use({
    isMobile: false,
    hasTouch: false,
    viewport: { width: 1280, height: 800 },
  });
  test('hidden desktop hints do not intercept navigation or global shortcuts', async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoHarness(page, scenario, daemon, 'simple');
    const editor = page.locator('.cm-content');
    const hint = editor.locator('.cm-followup-ghost');
    await editor.focus();
    await pushSuggestion(daemon, scenario.sessionId);
    await expect(hint).toBeVisible();
    await page.keyboard.type('run');
    await editor.press('ArrowLeft');
    await expect(hint).toHaveCount(0);
    await editor.press('ArrowRight');
    await expect(hint).toHaveText(' the tests');
    await editor.press('Shift+ArrowLeft');
    await expect(hint).toHaveCount(0);
    await editor.evaluate((el) => el.blur());
    await page.keyboard.press('Tab');
    await expect(editor).toHaveText('run');
    expect(daemon.promptRequests()).toHaveLength(0);
  });

  for (const action of [
    'Tab',
    'ArrowRight',
    'click',
    'click prefix',
    'Enter',
  ]) {
    test(`${action} separates filling from sending`, async ({
      page,
    }, testInfo) => {
      const scenario = createWebShellDaemonScenario();
      const daemon = await installScenario(page, scenario, testInfo);
      await gotoHarness(page, scenario, daemon, 'simple');
      const editor = page.locator('.cm-content');
      await editor.focus();
      await pushSuggestion(daemon, scenario.sessionId);
      const hint = editor.locator('.cm-followup-ghost');
      await expect(hint).toHaveText(SUGGESTION);
      await expect(page.locator(COMPOSER_SUBMIT)).toBeDisabled();
      await editor.press('Enter');
      await expect(hint).toHaveText(SUGGESTION);
      if (action !== 'click') {
        await page.keyboard.type('run');
        await expect(hint).toHaveText(' the tests');
      }
      if (action !== 'Enter') {
        if (action.startsWith('click')) await hint.click();
        else await editor.press(action);
        await expect(hint).toHaveCount(0);
        await expect(editor).toHaveText(SUGGESTION);
        await page.keyboard.type(' now');
      }
      expect(daemon.promptRequests()).toHaveLength(0);
      await editor.press('Enter');
      await expect.poll(() => daemon.promptRequests().length).toBe(1);
      expectPromptBodyToContainText(
        firstRequestBody(daemon.promptRequests()),
        action === 'Enter' ? 'run' : `${SUGGESTION} now`,
      );
    });
  }
});

test('@smoke mobile suggestion bar fills the textarea without submitting', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const send = page.locator(COMPOSER_SUBMIT);
  await expect(textarea).toBeVisible();
  await expect(page.locator('.cm-editor')).toHaveCount(0);
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  const idlePlaceholder = await textarea.getAttribute('placeholder');
  await pushSuggestion(daemon, scenario.sessionId);
  const bar = page.locator(FOLLOWUP_BAR);
  await expect(bar).toBeVisible();
  await expect(page.locator(FOLLOWUP_ACCEPT)).toHaveText(SUGGESTION);
  // Single surface: the bar carries the suggestion text; the textarea keeps
  // its ordinary placeholder instead of repeating it.
  await expect(textarea).toHaveAttribute('placeholder', idlePlaceholder!);
  await expect(textarea).not.toHaveAttribute('placeholder', SUGGESTION);
  await expect(send).toBeDisabled();
  await page.screenshot({
    path: testInfo.outputPath('followup-bar-simple-v4.png'),
  });
  await page.locator(FOLLOWUP_ACCEPT).tap();
  await expect(textarea).toHaveValue(SUGGESTION);
  await expect(textarea).toBeFocused();
  await expect(bar).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  await send.tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    SUGGESTION,
  );
  await expect(textarea).toHaveValue('');
});

test('@smoke mobile suggestion dismiss clears the placeholder and send', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const send = page.locator(COMPOSER_SUBMIT);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await page.locator(FOLLOWUP_DISMISS).tap();
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  await expect(textarea).toHaveValue('');
  await expect(textarea).not.toHaveAttribute('placeholder', SUGGESTION);
  await expect(send).toBeDisabled();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile clearing a matching prefix disables Send again', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('run');
  await expect(page.locator(COMPOSER_SUBMIT)).toBeEnabled();
  await textarea.clear();
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await expect(page.locator(COMPOSER_SUBMIT)).toBeDisabled();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile typing hides the suggestion bar and sends the draft', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await textarea.fill('something else');
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  await page.locator(COMPOSER_SUBMIT).tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'something else',
  );
});

test('@smoke mobile prefix typing sends only the draft without the bar', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await textarea.fill('run');
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  await page.locator(COMPOSER_SUBMIT).tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'run',
  );
});

test('@smoke mobile editing row carries no follow-up key while the chip bar accepts', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const editingRow = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(editingRow).toBeVisible();
  const idlePlaceholder = await textarea.getAttribute('placeholder');
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await expect(editingRow.locator(FOLLOWUP_ACCEPT)).toHaveCount(0);
  await expect(editingRow.locator(FOLLOWUP_DISMISS)).toHaveCount(0);
  await expect(
    editingRow.getByRole('button', { name: 'Fill in', exact: true }),
  ).toHaveCount(0);
  await expect(textarea).toHaveAttribute('placeholder', idlePlaceholder!);
  await page.screenshot({
    path: testInfo.outputPath('followup-bar-default-v4.png'),
  });
  await page.locator(FOLLOWUP_ACCEPT).tap();
  await expect(textarea).toHaveValue(SUGGESTION);
  await expect(textarea).toBeFocused();
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile slash-suggestion chip fills without submitting', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  await pushSuggestion(daemon, scenario.sessionId, '/help');
  await expect(page.locator(FOLLOWUP_ACCEPT)).toBeVisible();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const send = page.locator(COMPOSER_SUBMIT);
  await expect(send).toBeDisabled();
  await page.locator(FOLLOWUP_ACCEPT).tap();

  await expect(textarea).toHaveValue('/help');
  await expect(page.getByRole('dialog', { name: 'Help' })).toHaveCount(0);
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
  await send.tap();
  await expect(page.getByRole('dialog', { name: 'Help' })).toBeVisible();
});

test('@smoke mobile slash-prefix Send does not complete a local command', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  await pushSuggestion(daemon, scenario.sessionId, '/help');
  await expect(page.locator(FOLLOWUP_ACCEPT)).toBeVisible();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const send = page.locator(COMPOSER_SUBMIT);
  await textarea.fill('/he');
  await textarea.focus();
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(3, 3),
  );

  await send.tap();

  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    '/he',
  );
  await expect(page.getByRole('dialog', { name: 'Help' })).toHaveCount(0);
});

test('@smoke mobile a fully typed slash command keeps direct Send', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  await pushSuggestion(daemon, scenario.sessionId, '/help');
  await expect(page.locator(FOLLOWUP_ACCEPT)).toBeVisible();
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('/help');

  await page.locator(COMPOSER_SUBMIT).tap();

  await expect(page.getByRole('dialog', { name: 'Help' })).toBeVisible();
});

test('@smoke mobile switching sessions clears a pending slash suggestion without submitting', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple');
  await pushSuggestion(daemon, scenario.sessionId, '/help');
  await expect(page.locator(FOLLOWUP_ACCEPT)).toBeVisible();

  await page.goto('/session/previous-session');
  await daemon.sse.waitForConnection('previous-session');
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: 'previous-session',
      replayedCount: 0,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);

  await expect(page.locator(FOLLOWUP_ACCEPT)).toHaveCount(0);
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue('');
  await expect(page.locator(COMPOSER_SUBMIT)).toBeDisabled();
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile editing-row direction keys move the caret', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('aa\nbbb\ncc');
  const caret = () =>
    textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
  expect(await caret()).toBe(9);
  await page.locator('[data-web-shell-mobile-caret-up]').tap();
  expect(await caret()).toBe(5);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  expect(await caret()).toBe(9);
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(1, 1),
  );
  await page.locator('[data-web-shell-mobile-caret-right]').tap();
  expect(await caret()).toBe(2);
  expect(daemon.promptRequests()).toHaveLength(0);
  // The chip bar only renders with an empty draft (single-surface rule).
  await textarea.fill('');
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  // Evidence shots share one focus state: unfocused. The hide-keyboard slot
  // remains reserved but its button is hidden and disabled, with no hover tile.
  await textarea.evaluate((el) => el.blur());
  await page.mouse.move(0, 0);
  await expect(
    page.getByRole('button', { name: 'Hide keyboard', exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('followup-keys-row-v9.png'),
  });
});

test('@smoke mobile editing controls keep the keyboard and expand tail right aligned', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const keys = page.locator('[data-web-shell-mobile-editing-keys]');
  await textarea.fill('Keep editing actions available with a draft');
  await textarea.evaluate((el) => el.blur());
  const heightByWidth = new Map<number, number>();

  const isIosProject = isIosMobileProject(testInfo);
  const checkTail = async (keyboardVisible: boolean) => {
    const expectsKeyboardButton = keyboardVisible && !isIosProject;
    const expectsPlaceholder = !keyboardVisible && !isIosProject;
    for (const width of [240, 310, 320, 345, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect
        .poll(async () =>
          keys.evaluate(
            (group, { hasKeyboard, hasPlaceholder }) => {
              const buttons = Array.from(
                group.querySelectorAll<HTMLButtonElement>(
                  'button:not([aria-hidden="true"])',
                ),
              );
              const placeholder = group.querySelector<HTMLButtonElement>(
                'button[aria-hidden="true"]',
              );
              if (!hasPlaceholder && placeholder) return false;
              // Same floors as the composer spec: 24px at 240px, 26px through
              // the compact tier, 34px from 320px up.
              const buttonMinWidth =
                window.innerWidth <= 240
                  ? 24
                  : window.innerWidth >= 320
                    ? 34
                    : 26;
              if (
                hasPlaceholder &&
                (!placeholder ||
                  !placeholder.disabled ||
                  getComputedStyle(placeholder).visibility !== 'hidden' ||
                  placeholder.getBoundingClientRect().width < buttonMinWidth ||
                  placeholder.getBoundingClientRect().height < 36)
              ) {
                return false;
              }
              // The compact row's visual height is 36px with a transparent
              // ::before extending the vertical tap target back to 44px.
              const keyboardTarget = placeholder?.getBoundingClientRect();
              if (
                hasPlaceholder &&
                (keyboardTarget?.height !== 36 ||
                  getComputedStyle(placeholder!, '::before').top !== '-4px' ||
                  getComputedStyle(placeholder!, '::before').bottom !== '-4px')
              ) {
                return false;
              }
              const labels = buttons.map((button) =>
                button.getAttribute('aria-label'),
              );
              const expectedLabels = [
                'Move cursor up',
                'Move cursor down',
                'Move cursor right',
                'Insert slash',
                'Insert @',
                'Input history',
                ...(hasKeyboard ? ['Hide keyboard'] : []),
                'Expand editor',
              ];
              if (labels.join('\n') !== expectedLabels.join('\n')) return false;
              const rects = buttons.map((button) =>
                button.getBoundingClientRect(),
              );
              const expand = rects.at(-1)!;
              const expandRight = expand.x + expand.width;
              // All editing keys stay in the same compact row.
              const groupBounds = group.getBoundingClientRect();
              if (
                !rects.every(
                  (rect) =>
                    expandRight >= rect.x + rect.width - 1 &&
                    rect.width >= buttonMinWidth &&
                    rect.height === 36 &&
                    Math.abs(rect.y - expand.y) <= 1 &&
                    rect.left >= groupBounds.left - 1 &&
                    rect.x + rect.width <= groupBounds.right + 1,
                )
              ) {
                return false;
              }
              // Geometry declarations alone do not prove hit-testability.
              // The 4px band must resolve to the actual key above and below.
              if (
                !buttons.every((button) => {
                  const rect = button.getBoundingClientRect();
                  const x = rect.x + rect.width / 2;
                  return [rect.y - 3.5, rect.y + rect.height + 3.5].every(
                    (y) => {
                      const hit = document.elementFromPoint(x, y);
                      return hit === button || button.contains(hit);
                    },
                  );
                })
              ) {
                return false;
              }
              if (hasKeyboard) {
                const keyboard = rects.at(-2)!;
                if (
                  Math.abs(keyboard.y - expand.y) > 1 ||
                  expand.x < keyboard.x + keyboard.width
                ) {
                  return false;
                }
              }
              return true;
            },
            {
              hasKeyboard: expectsKeyboardButton,
              hasPlaceholder: expectsPlaceholder,
            },
          ),
        )
        .toBe(true);
      const height = (await keys.boundingBox())!.height;
      if (heightByWidth.has(width)) {
        expect(height).toBeCloseTo(heightByWidth.get(width)!, 0);
      }
      heightByWidth.set(width, height);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(width);
      await page.screenshot({
        path: testInfo.outputPath(
          `editing-tail-${keyboardVisible ? 'focused' : 'idle'}-${width}px-v9.png`,
        ),
      });
    }
  };

  await checkTail(false);
  await textarea.focus();
  await checkTail(true);
  if (isIosProject) {
    await textarea.evaluate((el) => el.blur());
  } else {
    await page
      .getByRole('button', { name: 'Hide keyboard', exact: true })
      .tap();
  }
  await expect(textarea).not.toBeFocused();
  await checkTail(false);
  await expect(keys.getByRole('button')).toHaveCount(7);
  await expect(
    page.getByRole('button', { name: 'Hide keyboard', exact: true }),
  ).toHaveCount(0);
});

test('@smoke mobile right key accepts the visible suggestion', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  const rightKey = page.locator('[data-web-shell-mobile-caret-right]');
  await expect(rightKey).toHaveAttribute('aria-label', 'Accept suggestion');
  await rightKey.tap();
  await expect(textarea).toHaveValue(SUGGESTION);
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile right key only moves on a typed prefix', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await textarea.fill('run');
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  const rightKey = page.locator('[data-web-shell-mobile-caret-right]');
  await expect(rightKey).toHaveAttribute('aria-label', 'Move cursor right');
  await expect(rightKey).toHaveAttribute('title', 'Move cursor right');
  await rightKey.tap();
  await expect(textarea).toHaveValue('run');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(1, 1),
  );
  await rightKey.tap();
  await expect(textarea).toHaveJSProperty('selectionStart', 2);
  await page.locator(COMPOSER_SUBMIT).tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'run',
  );
});

// Give each emoji a fresh page: refilling after a slash tap can disturb WebKit's caret.
for (const emoji of ['😀', '👨‍👩‍👧‍👦']) {
  test(`@smoke mobile right key steps whole graphemes and slash keeps emoji intact: ${emoji}`, async ({
    page,
  }, testInfo) => {
    const scenario = createWebShellDaemonScenario();
    const daemon = await installScenario(page, scenario, testInfo);
    await gotoHarness(page, scenario, daemon, 'default');
    const textarea = page.locator(COMPOSER_TEXTAREA);
    const caret = () =>
      textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
    const resetCaret = () =>
      textarea.evaluate((el: HTMLTextAreaElement) =>
        el.setSelectionRange(1, 1),
      );
    await textarea.fill(`A${emoji}B`);
    await resetCaret();
    await textarea.press('ArrowRight');
    expect(await caret()).toBe(1 + emoji.length);
    await resetCaret();
    await page.locator('[data-web-shell-mobile-caret-right]').tap();
    expect(await caret()).toBe(1 + emoji.length);
    await page.locator('[data-web-shell-mobile-insert-slash]').tap();
    await expect(textarea).toHaveValue(`A${emoji}/B`);
    expect(daemon.promptRequests()).toHaveLength(0);
  });
}

test('@smoke mobile vertical keys follow soft-wrapped lines like the native arrows', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const caret = () =>
    textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
  await textarea.fill('a'.repeat(150));
  for (const [hook, native] of [
    ['[data-web-shell-mobile-caret-up]', 'ArrowUp'],
    ['[data-web-shell-mobile-caret-down]', 'ArrowDown'],
  ] as const) {
    await textarea.evaluate((el: HTMLTextAreaElement) =>
      el.setSelectionRange(64, 64),
    );
    await page.locator(hook).tap();
    const touch = await caret();
    await textarea.evaluate((el: HTMLTextAreaElement) =>
      el.setSelectionRange(64, 64),
    );
    await textarea.focus();
    await page.keyboard.press(native);
    const nativeCaret = await caret();
    expect(touch).toBe(nativeCaret);
    expect(touch).not.toBe(0);
    expect(touch).not.toBe(150);
  }
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile up-move to a wrapped line end keeps the emoji whole', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const draft = '😀' + 'a'.repeat(60);
  await textarea.fill(draft);
  // WebKit can move the caret after slash insertion, even across a refill.
  // Compare both moves on the same draft before editing it.
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(6, 6),
  );
  await textarea.press('ArrowUp');
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(2);
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(6, 6),
  );
  await page.locator('[data-web-shell-mobile-caret-up]').tap();
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(2);
  await page.locator('[data-web-shell-mobile-insert-slash]').tap();
  const value = await textarea.evaluate(
    (el) => (el as HTMLTextAreaElement).value,
  );
  expect(value).toBe('😀/' + 'a'.repeat(60));
  expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(value)).toBe(false);
  expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value)).toBe(false);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile down after a horizontal move does not restore the old column', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('abc\ndef');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(1, 1),
  );
  await page.locator('[data-web-shell-mobile-caret-right]').tap();
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(2);
  await page.locator('[data-web-shell-mobile-caret-down]').tap();
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(6);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile keys stay responsive on a 50k draft without full-draft measurement', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.fill('a'.repeat(50000));
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(0, 0),
  );
  const timeClick = async (hook: string) =>
    page.evaluate((selector) => {
      const button = document.querySelector(selector) as HTMLButtonElement;
      const t0 = performance.now();
      button.click();
      return performance.now() - t0;
    }, hook);
  expect(await timeClick('[data-web-shell-mobile-caret-right]')).toBeLessThan(
    200,
  );
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(1);
  expect(await timeClick('[data-web-shell-mobile-caret-up]')).toBeLessThan(200);
  // Cached-mirror repeat is cheaper still.
  expect(await timeClick('[data-web-shell-mobile-caret-up]')).toBeLessThan(200);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile vertical run holds the preferred column through short lines', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const caret = () =>
    textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
  await textarea.fill('aaaa\nbb\ncccc');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(12, 12),
  );
  const up = page.locator('[data-web-shell-mobile-caret-up]');
  const down = page.locator('[data-web-shell-mobile-caret-down]');
  await up.tap();
  expect(await caret()).toBe(7);
  await up.tap();
  expect(await caret()).toBe(4);
  await down.tap();
  expect(await caret()).toBe(7);
  await down.tap();
  expect(await caret()).toBe(12);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile caret keys scroll long drafts back into the visible window', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const draft = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
  await textarea.fill(draft);
  const initialScroll = await textarea.evaluate((el: HTMLTextAreaElement) => {
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  expect(initialScroll).toBeGreaterThan(0);
  const up = page.locator('[data-web-shell-mobile-caret-up]');
  for (let i = 0; i < 15; i += 1) await up.tap();
  const after = await textarea.evaluate((el: HTMLTextAreaElement) => ({
    scrollTop: el.scrollTop,
    caret: el.selectionStart,
    clientHeight: el.clientHeight,
  }));
  expect(after.scrollTop).toBeLessThan(initialScroll);
  const caretLine = draft.slice(0, after.caret).split('\n').length - 1;
  const lineHeight = await textarea.evaluate(
    (el) => parseFloat(getComputedStyle(el).lineHeight) || 25.6,
  );
  expect(caretLine * lineHeight).toBeGreaterThanOrEqual(after.scrollTop);
  expect(caretLine * lineHeight + lineHeight).toBeLessThanOrEqual(
    after.scrollTop + after.clientHeight,
  );
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile dismiss does not focus the empty composer', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await textarea.evaluate((el) => el.blur());
  await page.locator(FOLLOWUP_DISMISS).tap();
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  await expect(textarea).not.toBeFocused();
  await expect(
    page.getByRole('button', { name: 'Hide keyboard', exact: true }),
  ).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile expanded dialog keeps the suggestion on its placeholder', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await page.getByRole('button', { name: 'Expand editor', exact: true }).tap();
  const expanded = page.locator('[data-web-shell-expanded-editor] textarea');
  await expect(expanded).toBeVisible();
  await expect(expanded).toBeFocused();
  await expect(expanded).toHaveAttribute('placeholder', SUGGESTION);
  await expect(expanded).toHaveAttribute('aria-label', SUGGESTION);
  await page.screenshot({
    path: testInfo.outputPath('followup-expanded-v7.png'),
  });
  await expanded.fill('run');
  await expect(expanded).not.toHaveAttribute('placeholder', SUGGESTION);
  await page.getByRole('button', { name: 'Done', exact: true }).tap();
  await expect(page.locator(COMPOSER_TEXTAREA)).toHaveValue('run');
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.locator(COMPOSER_SUBMIT).tap();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expectPromptBodyToContainText(
    firstRequestBody(daemon.promptRequests()),
    'run',
  );
});

test('@smoke mobile mirror does not accumulate and is discarded on clear', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const up = page.locator('[data-web-shell-mobile-caret-up]');
  const mirrorCount = () =>
    page.locator('[data-web-shell-caret-mirror]').count();
  await textarea.fill('a');
  await up.tap();
  expect(await mirrorCount()).toBe(1);
  for (let i = 2; i <= 10; i += 1) {
    await textarea.fill('a'.repeat(i));
    await up.tap();
  }
  expect(await mirrorCount()).toBe(1);
  await textarea.fill('');
  expect(await mirrorCount()).toBe(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile down lands on an empty next line and continues', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const down = page.locator('[data-web-shell-mobile-caret-down]');
  const caret = () =>
    textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
  await textarea.fill('abcd\n\nwxyz');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(3, 3),
  );
  await down.tap();
  expect(await caret()).toBe(5);
  await down.tap();
  expect(await caret()).toBe(9);
  await textarea.fill('hello\n\nworld');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(5, 5),
  );
  await down.tap();
  expect(await caret()).toBe(6);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile repeated up crosses a wrap boundary like native arrows', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const up = page.locator('[data-web-shell-mobile-caret-up]');
  const caret = () =>
    textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart);
  await textarea.fill('go ' + 'a'.repeat(60));
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(9, 9),
  );
  const seen: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    await up.tap();
    seen.push(await caret());
  }
  expect(seen).toEqual([3, 0, 0]);
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(9, 9),
  );
  await textarea.focus();
  const native: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    await page.keyboard.press('ArrowUp');
    native.push(await caret());
  }
  expect(native).toEqual(seen);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile caret and dismiss icons share the 18px sibling geometry', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  await pushSuggestion(daemon, scenario.sessionId);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  const expandSvg = page
    .getByRole('button', {
      name: 'Expand editor',
      exact: true,
    })
    .locator('svg');
  const caretSvg = page.locator('[data-web-shell-mobile-caret-up] svg');
  const dismissSvg = page.locator(`${FOLLOWUP_DISMISS} svg`);
  for (const [name, svg] of [
    ['expand', expandSvg],
    ['caret', caretSvg],
    ['dismiss', dismissSvg],
  ] as const) {
    expect(await svg.boundingBox(), name).toMatchObject({
      width: 18,
      height: 18,
    });
  }
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('mobile caret keys yield to an active IME composition', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await pushSuggestion(daemon, scenario.sessionId, 'abnicd more');
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await textarea.fill('abcd');
  await textarea.evaluate((el: HTMLTextAreaElement) =>
    el.setSelectionRange(2, 2),
  );
  await textarea.focus();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Input.imeSetComposition', {
    text: 'ni',
    selectionStart: 2,
    selectionEnd: 2,
    replacementStart: 2,
    replacementEnd: 2,
  });
  const before = await textarea.evaluate((el: HTMLTextAreaElement) => ({
    value: el.value,
    caret: el.selectionStart,
  }));
  expect(before.value).toBe('abnicd');
  await expect(
    page.locator('[data-web-shell-mobile-caret-right]'),
  ).toHaveAttribute('aria-label', 'Move cursor right');
  await page.locator('[data-web-shell-mobile-caret-up]').tap();
  await page.locator('[data-web-shell-mobile-caret-right]').tap();
  await page.locator('[data-web-shell-mobile-insert-slash]').tap();
  const during = await textarea.evaluate((el: HTMLTextAreaElement) => ({
    value: el.value,
    caret: el.selectionStart,
  }));
  expect(during).toEqual(before);
  await cdp.send('Input.imeSetComposition', {
    text: '',
    selectionStart: 0,
    selectionEnd: 0,
    replacementStart: 2,
    replacementEnd: 4,
  });
  await expect(textarea).toHaveValue('abcd');
  await page.locator('[data-web-shell-mobile-caret-right]').tap();
  expect(
    await textarea.evaluate((el) => (el as HTMLTextAreaElement).selectionStart),
  ).toBe(3);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile slash key inserts a literal slash', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  await textarea.tap();
  await page.locator('[data-web-shell-mobile-insert-slash]').tap();
  await expect(textarea).toHaveValue('/');
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile follow-up bar renders in Simplified Chinese', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'simple', 'zh-CN');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const idlePlaceholder = await textarea.getAttribute('placeholder');
  await pushSuggestion(daemon, scenario.sessionId, ZH_SUGGESTION);
  await expect(page.locator(FOLLOWUP_BAR)).toBeVisible();
  await expect(page.locator(FOLLOWUP_ACCEPT)).toHaveText(ZH_SUGGESTION);
  await expect(page.locator(FOLLOWUP_DISMISS)).toHaveAttribute(
    'aria-label',
    '忽略建议',
  );
  await expect(textarea).toHaveAttribute('placeholder', idlePlaceholder!);
  await expect(textarea).not.toHaveAttribute('placeholder', ZH_SUGGESTION);
  await page.screenshot({
    path: testInfo.outputPath('followup-bar-simple-zh-v2.png'),
  });
  await page.locator(FOLLOWUP_ACCEPT).tap();
  await expect(textarea).toHaveValue(ZH_SUGGESTION);
  expect(daemon.promptRequests()).toHaveLength(0);
});

test('@smoke mobile chip bar accepts in Simplified Chinese with caret keys only', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installScenario(page, scenario, testInfo);
  await gotoHarness(page, scenario, daemon, 'default', 'zh-CN');
  const textarea = page.locator(COMPOSER_TEXTAREA);
  const editingRow = page.locator('[data-web-shell-mobile-editing-actions]');
  await expect(editingRow).toBeVisible();
  const idlePlaceholder = await textarea.getAttribute('placeholder');
  await pushSuggestion(daemon, scenario.sessionId, ZH_SUGGESTION);
  await expect(page.locator(FOLLOWUP_ACCEPT)).toHaveText(ZH_SUGGESTION);
  await expect(editingRow.locator(FOLLOWUP_ACCEPT)).toHaveCount(0);
  await expect(
    editingRow.locator('[data-web-shell-mobile-caret-up]'),
  ).toHaveAttribute('aria-label', '光标上移');
  await expect(
    editingRow.locator('[data-web-shell-mobile-insert-slash]'),
  ).toHaveAttribute('aria-label', '插入斜杠');
  await expect(textarea).toHaveAttribute('placeholder', idlePlaceholder!);
  // Same unfocused evidence state as the English key-row shot.
  await expect(
    page.getByRole('button', { name: '收起键盘', exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('followup-keys-row-zh-v9.png'),
  });
  await page.locator(FOLLOWUP_ACCEPT).tap();
  await expect(textarea).toHaveValue(ZH_SUGGESTION);
  await expect(page.locator(FOLLOWUP_BAR)).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});
