/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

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

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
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

function waitTwoFrames(page: Page): Promise<void> {
  return page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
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

function createPopulatedEvents() {
  return [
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
}

function rectOf(locator: ReturnType<Page['locator']>) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  });
}

test('defaultMobileComposerCollapsed opens populated mobile sessions collapsed and reapplies across session switches @smoke', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const populatedEvents = createPopulatedEvents();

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
  let initialLoadSeen = false;
  let releaseInitialLoad!: () => void;
  const initialLoadGate = new Promise<void>((resolve) => {
    releaseInitialLoad = resolve;
  });
  await page.route(
    `**/session/${collapsedScenario.sessionId}/load`,
    async (route) => {
      initialLoadSeen = true;
      await initialLoadGate;
      await route.fallback();
    },
    { times: 1 },
  );
  // Install a document-level MutationObserver *before* navigation so even a
  // single first-paint expanded frame before `toBeHidden()` or across
  // `releaseInitialLoad()` -> `replay_complete` is caught.
  await page.addInitScript((targetSessionId) => {
    if (!window.location.search.includes(`sessionId=${targetSessionId}`)) {
      return;
    }
    const win = window as typeof window & {
      __composerFirstPaintSeen?: boolean;
      __composerExpandedBeforeReplay?: boolean;
      __composerFirstPaintObserver?: MutationObserver;
      __composerFirstPaintInspect?: (records: MutationRecord[]) => void;
    };
    win.__composerFirstPaintSeen = false;
    win.__composerExpandedBeforeReplay = false;
    const checkWrapper = (wrapper: Element | null) => {
      if (!wrapper) return;
      win.__composerFirstPaintSeen = true;
      if (!wrapper.className.includes('composerHidden')) {
        win.__composerExpandedBeforeReplay = true;
      }
    };
    const inspect = (records: MutationRecord[]) => {
      for (const record of records) {
        if (
          record.type === 'attributes' &&
          record.target instanceof Element &&
          record.target.querySelector('[data-web-shell-composer]') !== null
        ) {
          win.__composerFirstPaintSeen = true;
          if (!String(record.oldValue ?? '').includes('composerHidden')) {
            win.__composerExpandedBeforeReplay = true;
          }
          checkWrapper(record.target);
        } else if (record.type === 'childList') {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            const composer = node.matches('[data-web-shell-composer]')
              ? node
              : node.querySelector('[data-web-shell-composer]');
            if (composer) {
              checkWrapper(composer.parentElement);
            }
          }
        }
      }
    };
    const observer = new MutationObserver(inspect);
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
      attributeOldValue: true,
    });
    win.__composerFirstPaintInspect = inspect;
    win.__composerFirstPaintObserver = observer;
  }, collapsedScenario.sessionId);

  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  try {
    await page.goto(
      `/e2e/composer-layout-harness.html?defaultMobileComposerCollapsed=true&sidebar=true&tags=false&sessionId=${collapsedScenario.sessionId}`,
    );
    await expect.poll(() => initialLoadSeen).toBe(true);
    await expect(expandButton).toBeVisible();
    await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  } finally {
    releaseInitialLoad();
  }
  await completeReplay(page, collapsedDaemon, collapsedScenario.sessionId);
  const firstPaintTrace = await page.evaluate(() => {
    const win = window as typeof window & {
      __composerFirstPaintSeen?: boolean;
      __composerExpandedBeforeReplay?: boolean;
      __composerFirstPaintObserver?: MutationObserver;
      __composerFirstPaintInspect?: (records: MutationRecord[]) => void;
    };
    if (win.__composerFirstPaintObserver && win.__composerFirstPaintInspect) {
      win.__composerFirstPaintInspect(
        win.__composerFirstPaintObserver.takeRecords(),
      );
    }
    win.__composerFirstPaintObserver?.disconnect();
    return {
      seen: Boolean(win.__composerFirstPaintSeen),
      expandedBeforeReplay: Boolean(win.__composerExpandedBeforeReplay),
    };
  });
  expect(firstPaintTrace).toEqual({
    seen: true,
    expandedBeforeReplay: false,
  });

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
  await waitTwoFrames(page);
  await expect(textarea).not.toBeFocused();
  await page.screenshot({
    path: testInfo.outputPath('default-collapsed-expanded-on-tap.png'),
  });

  // Switching to another populated session via sidebar reapplies collapsed
  // default and stays collapsed once its replay finishes.
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  await sidebar.getByText('Second populated session').first().tap();
  await completeReplay(page, collapsedDaemon, 'sess-default-collapsed-2');
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();

  // Switching to a fresh empty session expands the composer and stays expanded
  // after welcome fade-in and post-switch frames settle.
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
        .locator('[data-welcome-header]')
        .evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  await waitTwoFrames(page);
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('default-collapsed-empty-session.png'),
  });
});

test('defaultMobileComposerCollapsed keeps empty welcome, empty session, and simple composer views expanded @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const populatedEvents = createPopulatedEvents();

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

test('defaultMobileComposerCollapsed="always" starts standalone and embedded welcome views collapsed with bottom-right FAB anchored cleanly @smoke', async ({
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
        .locator('[data-welcome-header]')
        .evaluate((el) => Number(getComputedStyle(el).opacity)),
    )
    .toBe(1);
  const standaloneExpandBox = (await expandButton.boundingBox())!;
  const headingBox = (await page
    .locator('[data-welcome-header]')
    .boundingBox())!;
  expect(standaloneExpandBox.x).toBeGreaterThan(300);
  expect(standaloneExpandBox.x + standaloneExpandBox.width).toBeLessThanOrEqual(
    390,
  );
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
  await waitTwoFrames(page);
  await expect(textarea).not.toBeFocused();
  const collapseButton = page.locator(
    '[data-web-shell-mobile-collapse-composer]',
  );
  await expect(collapseButton).toBeVisible();
  await collapseButton.tap();
  await expect(expandButton).toBeVisible();
  await expect(page.locator('[data-web-shell-composer]')).toBeHidden();
  await waitTwoFrames(page);
  const recollapsedExpandBox = (await expandButton.boundingBox())!;
  const recollapsedHeadingBox = (await page
    .locator('[data-welcome-header]')
    .boundingBox())!;
  expect(
    recollapsedExpandBox.y + recollapsedExpandBox.height,
  ).toBeLessThanOrEqual(844);
  expect(boxesOverlap(recollapsedExpandBox, recollapsedHeadingBox)).toBe(false);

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
  await waitTwoFrames(page);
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
  expect(embeddedExpandBox.x).toBeGreaterThan(300);
  expect(embeddedExpandBox.x + embeddedExpandBox.width).toBeLessThanOrEqual(
    390,
  );
  expect(embeddedExpandBox.y).toBeGreaterThan(600);
  expect(embeddedExpandBox.y + embeddedExpandBox.height).toBeLessThanOrEqual(
    844,
  );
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
});

test('defaultMobileComposerCollapsed="always" collapses card-rich welcome showcase without overlapping cards or floating menu @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const emptyScenario = createWebShellDaemonScenario({ events: [] });
  await installScenario(page, emptyScenario, testInfo);
  const expandButton = page.locator(
    '[data-web-shell-collapsed-composer-expand]',
  );
  const welcomeHeader = page.locator('[data-e2e-mobile-welcome-header]');
  const welcomeFooter = page.locator(
    '[data-e2e-mobile-welcome-footer]:visible',
  );

  // Card-rich welcome showcase (modeled after embedded host scenario cards):
  // compare expanded welcome (`true`) vs collapsed welcome (`'always'`) and
  // verify zero overlap between the card deck and the bottom-right FAB.
  await page.goto(
    '/e2e/composer-layout-harness.html?emptyMobileWelcome=true&welcomeShowcase=true&defaultMobileComposerCollapsed=true&sidebar=true&tags=false',
  );
  await expect(page.locator('[data-web-shell-composer]')).toBeVisible();
  await expect(
    page.locator('[data-web-shell-collapsed-composer-fab]'),
  ).toHaveCount(0);
  await expect(welcomeHeader).toBeVisible();
  await expect(welcomeFooter).toBeVisible();
  const expandedComposerBox = await rectOf(
    page.locator('[data-web-shell-composer]'),
  );
  const expandedShowcaseHeaderBox = await rectOf(welcomeHeader);
  const expandedShowcaseFooterBox = await rectOf(welcomeFooter);
  expect(expandedComposerBox.height).toBeGreaterThan(80);
  expect(
    expandedComposerBox.y + expandedComposerBox.height,
  ).toBeLessThanOrEqual(844);
  expect(expandedShowcaseFooterBox.height).toBeGreaterThan(0);
  expect(
    boxesOverlap(expandedShowcaseHeaderBox, expandedShowcaseFooterBox),
  ).toBe(false);
  expect(boxesOverlap(expandedComposerBox, expandedShowcaseHeaderBox)).toBe(
    false,
  );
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
  await waitTwoFrames(page);
  const showcaseHeaderBox = await rectOf(welcomeHeader);
  const showcaseFooterBox = await rectOf(welcomeFooter);
  const showcaseExpandBox = await rectOf(expandButton);
  const floatingMenuBox = await rectOf(
    page.locator('button[class*="hamburgerButtonFloating"]'),
  );
  expect(showcaseExpandBox.x).toBeGreaterThan(300);
  expect(showcaseExpandBox.x + showcaseExpandBox.width).toBeLessThanOrEqual(
    390,
  );
  expect(showcaseExpandBox.y).toBeGreaterThan(600);
  expect(showcaseExpandBox.y + showcaseExpandBox.height).toBeLessThanOrEqual(
    844,
  );
  expect(boxesOverlap(showcaseExpandBox, showcaseHeaderBox)).toBe(false);
  expect(boxesOverlap(showcaseExpandBox, showcaseFooterBox)).toBe(false);
  expect(boxesOverlap(floatingMenuBox, showcaseHeaderBox)).toBe(false);
  expect(boxesOverlap(showcaseHeaderBox, showcaseFooterBox)).toBe(false);
  const showcaseGap =
    showcaseFooterBox.y - (showcaseHeaderBox.y + showcaseHeaderBox.height);
  expect(showcaseGap).toBeGreaterThanOrEqual(0);
  expect(showcaseGap).toBeLessThan(36);
  await page.screenshot({
    path: testInfo.outputPath('default-always-welcome-cards-collapsed.png'),
  });
});
