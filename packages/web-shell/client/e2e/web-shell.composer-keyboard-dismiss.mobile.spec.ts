/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Touch keyboard dismissal on the welcome screen's first prompt. Runs under
// the `mobile-chromium` (Pixel 7) and `mobile-webkit` (iPhone 13) projects,
// where the composer renders the plain-textarea backend.

import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const COMPOSER_TEXTAREA = 'textarea[data-web-shell-composer-editor]';

type ComposerBlur = { type: 'blur()' | 'focusout'; value: string | null };

/**
 * Records every blur of the composer textarea together with the value it
 * held. Nothing about the composer's own wiring is patched: the shipped
 * configuration must reach the empty-value blur on its own.
 */
async function instrumentComposerBlur(page: Page): Promise<void> {
  await page.addInitScript((selector) => {
    const trace: ComposerBlur[] = [];
    (
      window as typeof window & { __composerBlurTrace: ComposerBlur[] }
    ).__composerBlurTrace = trace;
    const isComposer = (node: EventTarget | null) =>
      node instanceof Element && node.matches(selector);
    const { blur } = HTMLElement.prototype;
    HTMLElement.prototype.blur = function (this: HTMLElement) {
      if (isComposer(this)) {
        trace.push({
          type: 'blur()',
          value: (this as HTMLTextAreaElement).value,
        });
      }
      return blur.call(this);
    };
    document.addEventListener(
      'focusout',
      (event) => {
        if (isComposer(event.target)) {
          trace.push({
            type: 'focusout',
            value: (event.target as HTMLTextAreaElement).value,
          });
        }
      },
      true,
    );
  }, COMPOSER_TEXTAREA);
}

const readComposerBlurTrace = (page: Page) =>
  page.evaluate(
    () =>
      (window as typeof window & { __composerBlurTrace: ComposerBlur[] })
        .__composerBlurTrace,
  );

test('clears the welcome composer before dismissing the keyboard on the first prompt @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await instrumentComposerBlur(page);
  await page.goto('/?language=en');

  const welcome = page.locator(COMPOSER_TEXTAREA);
  await welcome.tap();
  await welcome.fill('hi');
  await expect(welcome).toBeFocused();
  await page.locator('[data-web-shell-composer-submit]').tap();

  await expect(page).toHaveURL(new RegExp(`/session/${scenario.sessionId}`));
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(JSON.stringify(daemon.promptRequests()[0]?.body)).toContain('hi');

  // The composer must dismiss the keyboard itself, after clearing. A browser
  // focus drop on the populated value would mean the pre-clear ordering this
  // dismissal exists to avoid.
  await expect(page.locator(COMPOSER_TEXTAREA)).not.toBeFocused();
  const trace = await readComposerBlurTrace(page);
  expect(
    trace.some(({ type, value }) => type === 'blur()' && value === ''),
  ).toBe(true);
  // No blur reached the input while it still held the submitted text.
  expect(
    trace.filter(({ type, value }) => type === 'focusout' && value !== ''),
  ).toEqual([]);
});
