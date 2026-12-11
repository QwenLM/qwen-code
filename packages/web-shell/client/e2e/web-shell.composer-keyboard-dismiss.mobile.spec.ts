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
 * held, and keeps that one input enabled. The shell disables the composer
 * while the first prompt prepares its session, and a browser may then drop
 * focus from the input by itself (before its text clears). Holding the input
 * focusable isolates the dismissal the composer schedules.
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
    const nativeSetAttribute = Element.prototype.setAttribute;
    const nativeRemoveAttribute = Element.prototype.removeAttribute;
    HTMLElement.prototype.blur = function (this: HTMLElement) {
      if (isComposer(this)) {
        trace.push({
          type: 'blur()',
          value: (this as HTMLTextAreaElement).value,
        });
      }
      return blur.call(this);
    };
    Element.prototype.setAttribute = function (
      this: Element,
      name: string,
      value: string,
    ) {
      if (name === 'disabled' && isComposer(this)) return;
      return nativeSetAttribute.call(this, name, value);
    };
    Element.prototype.removeAttribute = function (this: Element, name: string) {
      if (name === 'disabled' && isComposer(this)) return;
      return nativeRemoveAttribute.call(this, name);
    };
    Object.defineProperty(HTMLTextAreaElement.prototype, 'disabled', {
      configurable: true,
      get: () => false,
      set() {},
    });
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

test('dismisses the keyboard itself when the first prompt keeps the composer focused across the session switch @smoke', async ({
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

  // The same focused input followed the first prompt into its session; only
  // the composer's own deferred blur can have dismissed the keyboard.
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
