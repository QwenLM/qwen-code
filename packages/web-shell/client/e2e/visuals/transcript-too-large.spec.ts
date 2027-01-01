/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type Route } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
} from '../utils/mockDaemon';
import {
  captureScreenshot,
  clearFocus,
  freezeWallClock,
  installScenario,
  resolveBaseURL,
  VISUAL_VIEWPORT,
} from './harness';

const SESSION_ID = 'big-1';
const SNAPSHOT_BYTES = 1358873327;
const MAX_BYTES = 1073741824;

const TOO_LARGE_BODY = {
  error: `Transcript snapshot for session ${SESSION_ID} is too large to index (${SNAPSHOT_BYTES} bytes, max ${MAX_BYTES} bytes)`,
  code: 'transcript_too_large',
  sessionId: SESSION_ID,
  snapshotSize: SNAPSHOT_BYTES,
  maxBytes: MAX_BYTES,
  dimension: 'snapshot',
};

const COMPACTED_BODY = {
  v: 1,
  sessionId: SESSION_ID,
  status: 'compacted',
  beforeBytes: SNAPSHOT_BYTES,
  afterBytes: 160563200,
  savedBytes: SNAPSHOT_BYTES - 160563200,
  removedRecords: { attributionSnapshots: 4, redundantReanchors: 9 },
  rewiredParentUuids: 6,
  migratedAttributionSidecar: true,
};

interface SetupOptions {
  capability?: boolean;
  compactStatus?: 'compacted' | 'already_compact';
  busy?: boolean;
  /**
   * Delay the compact response (Node-side timer, unaffected by the frozen page
   * clock) so the in-flight spinner can be captured. The response still fulfills
   * eventually; a never-resolving handler can stall Playwright's interception.
   */
  compactDelayMs?: number;
  /** Answer every load after the first with this status instead of the 413. */
  reopenStatus?: number;
}

async function setup413(
  page: Page,
  baseURL: string,
  options: SetupOptions = {},
): Promise<void> {
  const scenario = createWebShellDaemonScenario({
    sessionId: SESSION_ID,
    displayName: 'Oversized history session',
    capabilities: {
      features: options.capability
        ? [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_transcript_compact',
          ]
        : [...DEFAULT_DAEMON_CAPABILITIES_FEATURES],
    },
  });
  await installScenario(page, scenario, baseURL);

  // The mock daemon answers `/events` in-page from its init-script fetch shim,
  // so only the network `/load` route can produce the 413 these captures drive.
  let loads = 0;
  const tooLarge = (route: Route) => {
    loads += 1;
    if (options.reopenStatus !== undefined && loads > 1) {
      return route.fulfill({
        status: options.reopenStatus,
        json: { error: 'reopen exploded' },
      });
    }
    return route.fulfill({ status: 413, json: TOO_LARGE_BODY });
  };
  await page.route(/\/session\/[^/]+\/load(?:\?|$)/, tooLarge);

  const compact = async (route: Route) => {
    if (options.compactDelayMs) {
      await new Promise((resolve) =>
        setTimeout(resolve, options.compactDelayMs),
      );
    }
    if (options.busy) {
      return route.fulfill({
        status: 409,
        json: {
          error: 'Session is busy',
          code: 'session_busy',
          sessionId: SESSION_ID,
        },
      });
    }
    return route.fulfill({
      json: {
        ...COMPACTED_BODY,
        status: options.compactStatus ?? 'compacted',
      },
    });
  };
  await page.route(/\/session\/[^/]+\/compact\/?$/, compact);
  await page.route(/\/workspaces\/[^/]+\/session\/[^/]+\/compact\/?$/, compact);
}

async function goto413(
  page: Page,
  theme: 'dark' | 'light',
  language = 'en',
): Promise<void> {
  await page.addInitScript(
    ([themeKey, themeValue, langKey, langValue]) => {
      try {
        window.localStorage.setItem(themeKey, themeValue);
        window.localStorage.setItem(langKey, langValue);
      } catch {
        // The query params below still apply.
      }
    },
    [
      'qwen-code-web-shell-theme',
      theme,
      'qwen-code-web-shell-language',
      language,
    ] as const,
  );
  await freezeWallClock(page);
  await page.goto(`/session/${SESSION_ID}?theme=${theme}&language=${language}`);
  await page.waitForLoadState('domcontentloaded');
  await expect(
    page.locator('[data-testid="transcript-too-large-notice"]'),
  ).toBeVisible({ timeout: 30_000 });
  await clearFocus(page);
}

test.use({ viewport: { ...VISUAL_VIEWPORT } });

test('desktop dark EN shows the recovery card', async ({ page }, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), { capability: true });
  await goto413(page, 'dark');
  await captureScreenshot(page, 'transcript-too-large-en-dark');
});

test('desktop light EN shows the recovery card', async ({ page }, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), { capability: true });
  await goto413(page, 'light');
  await captureScreenshot(page, 'transcript-too-large-en-light');
});

test('desktop dark zh-CN localizes the card', async ({ page }, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), { capability: true });
  await goto413(page, 'dark', 'zh-CN');
  await expect(
    page.locator('[data-testid="transcript-too-large-notice"]'),
  ).toContainText('会话历史过大，无法打开');
  await captureScreenshot(page, 'transcript-too-large-zh-dark');
});

test('no capability falls back to the download path', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), { capability: false });
  await goto413(page, 'dark');
  await expect(
    page.locator('[data-testid="transcript-too-large-download"]'),
  ).toBeVisible();
  await expect(
    page.locator('[data-testid="transcript-too-large-compact"]'),
  ).toHaveCount(0);
  await captureScreenshot(page, 'transcript-too-large-no-capability-dark');
});

test('compacting disables the action and shows a spinner', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), {
    capability: true,
    compactDelayMs: 60_000,
  });
  await goto413(page, 'dark');
  await page.locator('[data-testid="transcript-too-large-compact"]').click();
  await expect(
    page.locator('[data-testid="transcript-too-large-compact"]'),
  ).toBeDisabled();
  await captureScreenshot(page, 'transcript-too-large-compacting-dark');
});

test('compacted shows before/after feedback before reopening', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), {
    capability: true,
    compactStatus: 'compacted',
  });
  await goto413(page, 'dark');
  await page.locator('[data-testid="transcript-too-large-compact"]').click();
  await expect(
    page.locator('[data-testid="transcript-too-large-compacted"]'),
  ).toContainText('1.27 GiB → 153.1 MiB');
  await captureScreenshot(page, 'transcript-too-large-compacted-dark');
});

test('already_compact explains there is nothing to reclaim', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), {
    capability: true,
    compactStatus: 'already_compact',
  });
  await goto413(page, 'dark');
  await page.locator('[data-testid="transcript-too-large-compact"]').click();
  await expect(
    page.locator('[data-testid="transcript-too-large-already-compact"]'),
  ).toBeVisible();
  await captureScreenshot(page, 'transcript-too-large-already-compact-dark');
});

test('session_busy asks the user to retry shortly', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), {
    capability: true,
    busy: true,
  });
  await goto413(page, 'dark');
  await page.locator('[data-testid="transcript-too-large-compact"]').click();
  await expect(
    page.locator('[data-testid="transcript-too-large-busy"]'),
  ).toBeVisible();
  await captureScreenshot(page, 'transcript-too-large-busy-dark');
});

test('a failed reopen keeps the card and names the reason', async ({
  page,
}, testInfo) => {
  await setup413(page, resolveBaseURL(testInfo), {
    capability: true,
    reopenStatus: 500,
  });
  await goto413(page, 'dark');
  await page.locator('[data-testid="transcript-too-large-reopen"]').click();
  // The card owns the only inline error surface for this failure: dropping it
  // on the load error left the user on a blank chat with no diagnostic at all.
  const error = page.locator('[data-testid="transcript-too-large-error"]');
  await expect(error).toContainText('Reopen failed');
  await expect(error).toContainText('reopen exploded');
  await expect(
    page.locator('[data-testid="transcript-too-large-notice"]'),
  ).toBeVisible();
  await captureScreenshot(page, 'transcript-too-large-reopen-failed-dark');
});

test('mobile 390px EN keeps the card readable', async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({
    baseURL: resolveBaseURL(testInfo),
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await setup413(page, resolveBaseURL(testInfo), { capability: true });
  await goto413(page, 'dark');
  await captureScreenshot(page, 'transcript-too-large-mobile-en-dark');
  await context.close();
});

test('mobile 390px zh-CN keeps the card readable', async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({
    baseURL: resolveBaseURL(testInfo),
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await setup413(page, resolveBaseURL(testInfo), { capability: true });
  await goto413(page, 'dark', 'zh-CN');
  await captureScreenshot(page, 'transcript-too-large-mobile-zh-dark');
  await context.close();
});
