import { devices, expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

// The 390px case walks geometry, multiselect and the badge-opened sheet in one
// session; measured at ~40s of work, which sits on the 60s default under load.
test.setTimeout(120_000);

const WORKSPACE_CWD = '/tmp/mobile-sidebar-readability/qwen-code';
const NOW = '2026-12-11T08:00:00.000Z';

function createReadabilityScenario() {
  return createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: 'sess-plain-idle',
    displayName:
      'Audit Web Shell mobile sidebar typography truncation and touch hit targets',
    capabilities: {
      qwenCodeVersion: '0.29.9',
      features: [
        'session_events',
        'session_organization',
        'session_archive',
        'session_archive_idle_guard',
        'session_delete_idle_guard',
        'session_export',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
        'session_pr_refresh',
      ],
      workspaces: [
        { id: 'ws-primary', cwd: WORKSPACE_CWD, primary: true, trusted: true },
      ],
    },
    sessions: [
      {
        sessionId: 'sess-pr-running',
        workspaceCwd: WORKSPACE_CWD,
        displayName:
          'Fix native scanner unavailable reason & bootstrap projection',
        createdAt: '2026-12-11T07:00:00.000Z',
        updatedAt: '2026-12-11T07:59:00.000Z',
        recencyAt: '2026-12-11T07:59:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
        branch: { name: 'fix/native-scanner-warning', baseBranch: 'main' },
        prs: [
          {
            number: 19867,
            url: 'https://github.com/QwenLM/qwen-code/pull/19867',
            state: 'open',
            activity: {
              observedAt: NOW,
              commentsObservedAt: NOW,
              headSha: 'a'.repeat(40),
              mergeable: 'mergeable',
              checks: 'failing',
              failingChecks: ['CI / unit', 'CI / lint'],
              failingChecksTotal: 2,
              pendingChecks: ['CI / e2e'],
              pendingChecksTotal: 1,
              unresolvedReviewThreads: 3,
              reviewDecision: 'changes_requested',
            },
          },
          {
            number: 19804,
            url: 'https://github.com/QwenLM/qwen-code/pull/19804',
            state: 'merged',
          },
          {
            number: 19591,
            url: 'https://github.com/QwenLM/qwen-code/pull/19591',
            state: 'merged',
          },
        ],
      },
      {
        sessionId: 'sess-pr-idle',
        workspaceCwd: WORKSPACE_CWD,
        displayName:
          'Harden workflow-history retention & symlink realpath guards',
        createdAt: '2026-12-11T06:30:00.000Z',
        updatedAt: '2026-12-11T07:50:00.000Z',
        recencyAt: '2026-12-11T07:50:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
        branch: { name: 'fix/workflow-history-hardening', baseBranch: 'main' },
        prs: [
          {
            number: 19802,
            url: 'https://github.com/QwenLM/qwen-code/pull/19802',
            state: 'open',
            activity: {
              observedAt: NOW,
              commentsObservedAt: NOW,
              headSha: 'b'.repeat(40),
              mergeable: 'mergeable',
              checks: 'passing',
              unresolvedReviewThreads: 3,
            },
          },
          {
            number: 19599,
            url: 'https://github.com/QwenLM/qwen-code/pull/19599',
            state: 'merged',
          },
        ],
      },
      {
        sessionId: 'sess-plain-idle',
        workspaceCwd: WORKSPACE_CWD,
        displayName:
          'Audit Web Shell mobile sidebar typography truncation and touch hit targets',
        createdAt: '2026-12-11T05:30:00.000Z',
        updatedAt: '2026-12-11T07:30:00.000Z',
        recencyAt: '2026-12-11T07:30:00.000Z',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: 'sess-worktree-attention',
        workspaceCwd: WORKSPACE_CWD,
        displayName: 'Worktree session awaiting approval for integration check',
        createdAt: '2026-12-11T05:00:00.000Z',
        updatedAt: '2026-12-11T07:20:00.000Z',
        recencyAt: '2026-12-11T07:20:00.000Z',
        clientCount: 1,
        hasActivePrompt: true,
        isWaitingForPermission: true,
        worktree: {
          slug: 'wt-mobile-sidebar',
          branch: 'feat/mobile-sidebar-fix',
          path: '/tmp/mobile-sidebar-readability/wt-mobile-sidebar',
        },
      },
    ],
  });
}

async function verifyViewportReadability(
  browser: import('@playwright/test').Browser,
  browserName: string,
  baseURL: string,
  label: 'iphone13-390' | 'iphonese-320',
  viewport: { width: number; height: number },
  minTitleWidth: number,
) {
  const baseDevice =
    browserName === 'webkit' ? devices['iPhone 13'] : devices['Pixel 7'];
  const context = await browser.newContext({
    ...baseDevice,
    viewport,
    reducedMotion: 'reduce',
    baseURL,
  });
  const page = await context.newPage();
  try {
    const scenario = createReadabilityScenario();
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}?lang=en`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );

    await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
    const aside = page.locator('aside[aria-label="Workspace sidebar"]');
    await expect(aside).toBeVisible();
    if (viewport.width === 320) {
      await expect(aside).toHaveAttribute('data-narrow', '');
    } else {
      await expect(aside).not.toHaveAttribute('data-narrow');
    }
    await expect(aside).not.toHaveAttribute('data-ultra-narrow');
    await expect(aside.locator('[data-web-shell-navigation-rail]')).toHaveCount(
      0,
    );
    const home = aside.locator('[data-web-shell-home-column]');
    expect((await home.boundingBox())?.width).toBeCloseTo(
      viewport.width === 320 ? 276 : 331.5,
      1,
    );

    const firstRow = aside.locator('[class*="sessionRow"]').first();
    await expect(firstRow).toBeVisible();

    const navigation = aside.locator('[data-web-shell-navigation-trigger]');
    await navigation.tap();
    const menu = page.locator('[data-web-shell-sidebar-more]');
    const homeButton = menu.getByRole('button', { name: /^Home(?::|$)/ });
    await expect(homeButton).toBeVisible();
    const layout = await homeButton.evaluate((button) => {
      const first = button.getBoundingClientRect();
      const next = button.nextElementSibling!.getBoundingClientRect();
      const nav = button.closest('nav')!;
      return {
        paired: first.top === next.top && first.right <= next.left,
        height: first.height,
        overflow: nav.scrollWidth - nav.clientWidth,
      };
    });
    expect(layout.paired).toBe(viewport.width === 390);
    expect(layout.height).toBeGreaterThanOrEqual(44);
    expect(layout.overflow).toBeLessThanOrEqual(1);
    await homeButton.focus();
    await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(navigation).toBeFocused();
    await expect(page.locator('[role="tooltip"]')).toHaveCount(0);

    // Synthetic mouse pointerover on a row inside the mobile drawer must not pop a desktop tooltip.
    await firstRow.dispatchEvent('pointerover', {
      bubbles: true,
      pointerType: 'mouse',
    });
    // The popover's own open delay is 300ms; waiting exactly that long would let
    // a regression mount just after the assertion. Sit well past it.
    await page.waitForTimeout(600);
    await expect(
      page.locator('[data-web-shell-session-details-content]'),
    ).toHaveCount(0);

    // Verify row geometry, ellipsis truncation, merged running indicator, and aligned More actions.
    const geometry = await page.evaluate(() => {
      const asideEl = document.querySelector(
        'aside[aria-label="Workspace sidebar"]',
      )!;
      const rows = Array.from(
        asideEl.querySelectorAll('[class*="sessionRow"]'),
      );
      return rows.map((row) => {
        const title = row.querySelector<HTMLElement>(
          '[data-web-shell-session-title]',
        )!;
        const inner = row.querySelector<HTMLElement>(
          '[class*="sessionTextInner"]',
        )!;
        const more = row.querySelector<HTMLButtonElement>(
          'button[aria-label="More actions"]',
        )!;
        const badge = row.querySelector<HTMLElement>(
          '[data-web-shell-pr-badge]',
        );
        const loading = row.querySelector<HTMLElement>(
          '[class*="sessionLoading"]',
        );
        const tRect = title.getBoundingClientRect();
        const iRect = inner.getBoundingClientRect();
        const mRect = more.getBoundingClientRect();
        const innerStyle = getComputedStyle(inner);
        const range = document.createRange();
        range.selectNodeContents(inner);
        // Group client rects by vertical baseline: Chromium can split a single
        // line into multiple horizontal rects across punctuation/ellipsis, so
        // counting distinct line tops measures real wrapping.
        const innerLineCount = new Set(
          Array.from(range.getClientRects()).map((rect) =>
            Math.round(rect.top / 2),
          ),
        ).size;
        return {
          titleText: title.textContent?.trim() ?? '',
          rowOverflow: row.scrollWidth - row.clientWidth,
          titleWidth: tRect.width,
          innerWidth: iRect.width,
          innerHeight: iRect.height,
          innerLineHeight: Number.parseFloat(innerStyle.lineHeight),
          innerLineCount,
          innerOverflow: inner.scrollWidth - inner.clientWidth,
          innerTextOverflow: innerStyle.textOverflow,
          badgeTag: badge?.tagName ?? null,
          badgeBelowTitle:
            badge !== null
              ? badge.getBoundingClientRect().top >= tRect.bottom - 1
              : null,
          badgeWidth: badge?.getBoundingClientRect().width ?? null,
          badgeHeight: badge?.getBoundingClientRect().height ?? null,
          moreRight: mRect.right,
          moreWidth: mRect.width,
          hasLoadingSpinner: Boolean(loading),
          // Merging the running indicators is only correct while the left slot
          // still carries the state; asserting the right spinner alone would
          // pass for a row that lost both.
          leftCarriers: [
            'data-web-shell-session-running',
            'data-web-shell-session-active-work',
            'data-web-shell-session-background-running',
            'data-web-shell-session-completed-unread',
            'data-live-starting-session',
          ].filter((attr) => row.querySelector(`[${attr}]`) !== null),
        };
      });
    });

    expect(geometry.length, label).toBeGreaterThanOrEqual(4);
    const moreRights = geometry.map((g) => g.moreRight);
    expect(
      Math.max(...moreRights) - Math.min(...moreRights),
      `${label}: More actions buttons must align vertically`,
    ).toBeLessThanOrEqual(0.5);

    for (const row of geometry) {
      expect(row.rowOverflow, `${label}: ${row.titleText}`).toBeLessThanOrEqual(
        0,
      );
      expect(
        row.titleWidth,
        `${label}: ${row.titleText}`,
      ).toBeGreaterThanOrEqual(minTitleWidth);
      expect(
        row.innerWidth,
        `${label}: inner span must shrink to title width for ellipsis`,
      ).toBeLessThanOrEqual(row.titleWidth + 0.5);
      expect(row.innerTextOverflow, `${label}: ${row.titleText}`).toBe(
        'ellipsis',
      );
      // Pin single-line rendering directly: `text-overflow: ellipsis` still
      // computes to 'ellipsis' and `innerOverflow > 0` can still hold when a
      // wrapped title contains a long token, whereas line count / box height
      // jumps immediately if `white-space: nowrap` is dropped.
      expect(
        row.innerLineCount,
        `${label}: ${row.titleText} stays on one line`,
      ).toBe(1);
      expect(
        row.innerHeight,
        `${label}: ${row.titleText} single-line height`,
      ).toBeLessThanOrEqual(row.innerLineHeight + 1);
      expect(
        row.moreWidth,
        `${label}: ${row.titleText}`,
      ).toBeGreaterThanOrEqual(36);
      expect(row.hasLoadingSpinner, `${label}: ${row.titleText}`).toBe(false);
      if (row.badgeTag !== null) {
        expect(row.badgeTag, `${label}: ${row.titleText}`).toBe('BUTTON');
        expect(row.badgeBelowTitle, `${label}: ${row.titleText}`).toBe(true);
        // This PR makes the compact badge the Action Sheet trigger, so its own
        // hit box has to meet the same touch minimum as the More button next to
        // it. computed text-overflow and the badge's tag say nothing about size.
        expect(
          row.badgeWidth,
          `${label}: ${row.titleText} badge width`,
        ).toBeGreaterThanOrEqual(36);
        expect(
          row.badgeHeight,
          `${label}: ${row.titleText} badge height`,
        ).toBeGreaterThanOrEqual(36);
      }
    }

    // Real overflow alongside the single-line assertions above proves long
    // titles genuinely truncate rather than fitting untruncated.
    const truncated = geometry.filter(
      (row) => row.titleText.length >= 40 && row.innerOverflow > 0,
    );
    expect(
      truncated.length,
      `${label}: long titles must actually overflow their box`,
    ).toBeGreaterThanOrEqual(2);

    // The fixture's running row must keep exactly one carrier, on the left.
    const running = geometry.find((row) =>
      row.titleText.startsWith('Fix native scanner'),
    );
    expect(running, `${label}: running fixture row missing`).toBeDefined();
    expect(running!.leftCarriers, `${label}: running row carriers`).toEqual([
      'data-web-shell-session-running',
    ]);
    // Two fixture sessions carry PRs, so the badge assertions above must not be
    // silently skipped for every row.
    expect(
      geometry.filter((row) => row.badgeTag !== null).length,
      `${label}: PR badges rendered`,
    ).toBeGreaterThanOrEqual(2);

    if (label === 'iphone13-390') {
      // Multiselect checkboxes must keep clear spacing from the first title character.
      const selectBtn = aside.getByRole('button', {
        name: 'Select sessions',
        exact: true,
      });
      await selectBtn.tap();
      const selectionGaps = await page.evaluate(() => {
        const rows = Array.from(
          document.querySelectorAll('[class*="selectionRow"]'),
        );
        return rows.map((row) => {
          const circle = row
            .querySelector('[class*="selectionCircle"]')!
            .getBoundingClientRect();
          const title = row
            .querySelector('[data-web-shell-session-title]')!
            .getBoundingClientRect();
          return title.left - circle.right;
        });
      });
      expect(selectionGaps.length).toBeGreaterThanOrEqual(4);
      for (const gap of selectionGaps) {
        expect(gap).toBeGreaterThanOrEqual(8);
      }
      await selectBtn.tap();

      // Tapping a sidebar PR badge opens SessionActionSheet with deduplicated primaryItem.
      const prRow = aside
        .locator('[class*="sessionRow"]')
        .filter({ hasText: 'Harden workflow-history' })
        .first();
      const prBadge = prRow.locator('button[data-web-shell-pr-badge]').first();
      await prBadge.tap();
      const sheet = page.locator('[data-web-shell-session-action-sheet]');
      await expect(sheet).toBeVisible();
      await expect(
        sheet.locator(
          '[data-web-shell-session-pr-primary="unresolved_threads"]',
        ),
      ).toContainText('3 unresolved review threads');
      const details = sheet.locator('[data-web-shell-pr-attention-details]');
      await expect(
        details.locator('[data-pr-signal="unresolved_threads"]'),
      ).toHaveCount(0);
      await expect(details.locator('[data-pr-meta]')).toContainText(
        'Remote head bbbbbbb',
      );
      await expect(
        sheet.locator('[data-web-shell-session-pr-open-console="19802"]'),
      ).toBeVisible();
      await expect(
        sheet.locator('[data-web-shell-session-pr-open-external="19802"]'),
      ).toBeVisible();

      // A badge-opened sheet must hand focus back to the badge on close, the
      // same way a More-triggered sheet returns to its own trigger.
      await sheet.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(prBadge).toBeFocused();
    }

    // No hint should survive the drawer closing with navigation focused.
    await navigation.focus();
    await page.keyboard.press('Escape');
    await expect(aside).toBeHidden();
    await page.waitForTimeout(600);
    await expect(page.locator('[role="tooltip"]')).toHaveCount(0);
  } finally {
    await context.close();
  }
}

test('iPhone 13 (390px) mobile sidebar keeps two-line PR readability, ellipsis, aligned More triggers, multiselect spacing, and deduplicated PR ActionSheet @smoke', async ({
  browser,
  browserName,
}, testInfo) => {
  await verifyViewportReadability(
    browser,
    browserName,
    String(testInfo.project.use.baseURL),
    'iphone13-390',
    { width: 390, height: 844 },
    170,
  );
});

test('iPhone SE (320px) mobile sidebar keeps readable ellipsis titles and zero horizontal overflow @smoke', async ({
  browser,
  browserName,
}, testInfo) => {
  await verifyViewportReadability(
    browser,
    browserName,
    String(testInfo.project.use.baseURL),
    'iphonese-320',
    { width: 320, height: 568 },
    115,
  );
});

test('a 430px drawer stays wide because the column clears the 280px threshold @smoke', async ({
  browser,
  browserName,
}, testInfo) => {
  // The drawer clamps to clamp(min(276px, 100%), 85%, 420px): 85% of 430 is
  // 365.5, and the collapsed navigation leaves all of it to the session column
  // (341.5px after padding), so it must NOT be flagged narrow.
  // A model that capped the drawer at 340px reported 260px and hid the branch
  // glyph on these larger phones.
  const baseURL = String(testInfo.project.use.baseURL);
  const baseDevice =
    browserName === 'webkit' ? devices['iPhone 13'] : devices['Pixel 7'];
  const context = await browser.newContext({
    ...baseDevice,
    viewport: { width: 430, height: 932 },
    reducedMotion: 'reduce',
    baseURL,
  });
  const page = await context.newPage();
  try {
    const scenario = createReadabilityScenario();
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}?lang=en`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    await page.getByRole('button', { name: 'Toggle menu', exact: true }).tap();
    const aside = page.locator('aside[aria-label="Workspace sidebar"]');
    await expect(aside).toBeVisible();
    await expect(aside.locator('[class*="sessionRow"]').first()).toBeVisible();

    const measured = await aside.evaluate((el) => {
      const home = el.querySelector('[data-web-shell-home-column]');
      return {
        drawerWidth: el.getBoundingClientRect().width,
        homeWidth: home ? home.getBoundingClientRect().width : null,
      };
    });
    expect(measured.drawerWidth).toBeCloseTo(365.5, 1);
    expect(measured.homeWidth).toBeCloseTo(365.5, 1);
    await expect(aside).not.toHaveAttribute('data-narrow');
    await expect(aside).not.toHaveAttribute('data-ultra-narrow');
  } finally {
    await context.close();
  }
});

test('docked coarse-pointer rail still renders the Home tooltip on mouse hover (positive control) @smoke', async ({
  browser,
  browserName,
}, testInfo) => {
  // Positive control for the `[role="tooltip"]` locator used in the drawer
  // suppression checks above, and real-browser proof that coarse media alone
  // does not disable rail hints when the sidebar is docked.
  const baseURL = String(testInfo.project.use.baseURL);
  const baseDevice =
    browserName === 'webkit' ? devices['iPhone 13'] : devices['Pixel 7'];
  const context = await browser.newContext({
    ...baseDevice,
    viewport: { width: 1024, height: 720 },
    reducedMotion: 'reduce',
    baseURL,
  });
  const page = await context.newPage();
  try {
    const scenario = createReadabilityScenario();
    const daemon = await installMockDaemon(page, scenario, { baseURL });
    await page.goto(`/session/${scenario.sessionId}?lang=en`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: scenario.sessionId,
        replayedCount: scenario.events.length,
      }),
    );
    const aside = page.locator('aside[aria-label="Workspace sidebar"]');
    await expect(aside).toBeVisible();
    const homeTrigger = aside.locator('[data-web-shell-home-trigger]');
    await expect(homeTrigger).toBeVisible();
    await homeTrigger.dispatchEvent('pointerover', {
      bubbles: true,
      pointerType: 'mouse',
    });
    const tooltip = page.locator('[role="tooltip"]');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toContainText('Home');
  } finally {
    await context.close();
  }
});
