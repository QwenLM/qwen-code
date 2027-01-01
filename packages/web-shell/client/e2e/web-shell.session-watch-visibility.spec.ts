import {
  closePrDetailsByMovingAway,
  openPrDetailsByHover,
} from './utils/prDetailsHover';
import { expect, type Locator, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

async function resolveColorToken(host: Locator, token: string) {
  return host.evaluate((el, cssVar) => {
    const probe = document.createElement('span');
    probe.style.color = `var(${cssVar})`;
    el.appendChild(probe);
    try {
      return getComputedStyle(probe).color;
    } finally {
      probe.remove();
    }
  }, token);
}

async function expectCompactWatch(summary: Locator, rtl = false) {
  const dot = summary.locator('[data-pr-attention-dot]');
  const pr = summary.locator(':scope > svg');
  const watch = summary.locator('[data-autofix-pr-badge-state] svg');
  await expect(dot).toBeVisible();
  await expect(pr).toBeVisible();
  await expect(watch).toBeVisible();
  const button = (await summary.boundingBox())!;
  expect(Math.min(button.width, button.height)).toBeGreaterThanOrEqual(43.9);
  const first = (await pr.boundingBox())!;
  const second = (await watch.boundingBox())!;
  const point = (await dot.boundingBox())!;
  expect(Math.abs(first.y - second.y)).toBeLessThan(1);
  const [left, right] = rtl ? [second, first] : [first, second];
  expect(left.x + left.width).toBeLessThan(right.x);
  expect(point.y + point.height).toBeLessThan(Math.min(first.y, second.y));
  const dotCenter = point.x + point.width / 2;
  expect(dotCenter).toBeGreaterThan(first.x);
  expect(dotCenter).toBeLessThan(first.x + first.width);
}

for (const mobile of [false, true]) {
  test.describe(mobile ? 'narrow touch' : 'desktop', () => {
    test.use({
      hasTouch: mobile,
      isMobile: mobile,
      viewport: { width: mobile ? 320 : 1280, height: 720 },
    });
    test('shows human requests alongside failing checks without hover @smoke', async ({
      page,
      baseURL,
    }, testInfo) => {
      const sessionId = 'watch-visibility';
      const workspaceCwd = '/tmp/session-watch';
      const observedAt = new Date().toISOString();
      const url = 'https://github.com/example/repo/pull/12345';
      const watchingUrl = 'https://github.com/example/repo/pull/12346';
      const fixingUrl = 'https://github.com/example/repo/pull/12347';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId,
        displayName: 'Watch visibility',
        sessions: [
          {
            sessionId: 'watching-session',
            workspaceCwd,
            displayName: 'Review the latest changes to the sidebar layout',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [{ number: 12346, url: watchingUrl, state: 'open' }],
          },
          {
            sessionId: 'fixing-session',
            workspaceCwd,
            displayName: 'Fix the sidebar layout with a long branch title',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [{ number: 12347, url: fixingUrl, state: 'open' }],
          },
          {
            sessionId,
            workspaceCwd,
            displayName: 'Watch visibility',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [
              {
                number: 12345,
                url,
                state: 'open',
                activity: {
                  observedAt,
                  commentsObservedAt: observedAt,
                  headSha: 'a'.repeat(40),
                  checks: 'failing',
                  failingChecks: ['CI'],
                  reviewDecision: 'changes_requested',
                },
              },
            ],
          },
        ],
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_live_state',
            'workspace_session_metadata',
            'workspace_qualified_rest_core',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(baseURL),
      });
      await page.route('**/autofix-pr/watches', (route) =>
        route.fulfill({
          json: {
            available: true,
            root: workspaceCwd,
            watches: [
              {
                pr: 12345,
                repo: 'example/repo',
                host: 'github.com',
                url,
                session: sessionId,
                stopped: null,
                ended: null,
                checkedRecently: true,
                lastCheck: observedAt,
                watch: { every: 2, reply: true, instructions: '' },
                needsHuman: [1, 2].map((n) => ({
                  sha: 'a'.repeat(40),
                  at: observedAt,
                  text: `Question ${n}`,
                })),
                fix: null,
              },
              {
                pr: 12346,
                repo: 'example/repo',
                host: 'github.com',
                url: watchingUrl,
                session: 'watching-session',
                stopped: null,
                ended: null,
                checkedRecently: true,
                lastCheck: observedAt,
                watch: { every: 2, reply: true, instructions: '' },
                needsHuman: [],
                fix: null,
              },
              {
                pr: 12347,
                repo: 'example/repo',
                host: 'github.com',
                url: fixingUrl,
                session: 'fixing-session',
                stopped: null,
                ended: null,
                checkedRecently: true,
                lastCheck: observedAt,
                watch: { every: 2, reply: true, instructions: '' },
                needsHuman: [],
                fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
              },
            ],
          },
        }),
      );
      await page.goto(`/session/${sessionId}?lang=en`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const summary = page.locator('[data-web-shell-session-pr-summary]');
      const marker = '[data-autofix-pr-badge-state="needsHuman"]';
      if (mobile) {
        const title = page
          .getByTestId('chat-context-header')
          .locator('[class*="primaryContent"]');
        expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(30);
      }
      await expect(summary.locator(marker)).toHaveText(
        mobile ? '2' : 'Human 2',
      );
      await expect(summary.locator(`${marker} svg`)).toBeVisible();
      await expect(summary).toHaveAccessibleName(/Human 2/);
      await expect(summary).toHaveAccessibleName(/Checks failing/i);
      if (mobile) await expectCompactWatch(summary);
      for (const target of [
        summary,
        summary.locator(`${marker} span`),
        page.getByTestId('chat-context-header'),
      ]) {
        await expect(target).toBeInViewport({ ratio: 1 });
        expect(
          await target.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
      await page.screenshot({ path: testInfo.outputPath('watch.png') });
      if (mobile) await page.getByRole('button', { name: 'Toggle menu' }).tap();
      const badge = page
        .locator('aside [data-web-shell-pr-badge]:visible')
        .filter({ hasText: '#12346' })
        .first();
      const signal = badge.locator('[data-autofix-pr-badge-state="watching"]');
      await expect(signal.locator('svg')).toBeVisible();
      await expect(badge).toHaveAccessibleName(/Watching/i);
      await expect(signal).toBeInViewport();
      expect((await signal.boundingBox())!.width).toBeLessThanOrEqual(13);
      const mutedColor = await resolveColorToken(badge, '--muted-foreground');
      await expect(signal).toHaveCSS('color', mutedColor);
      const fixingBadge = page
        .locator('aside [data-web-shell-pr-badge]:visible')
        .filter({ hasText: '#12347' })
        .first();
      const fixingSignal = fixingBadge.locator(
        '[data-autofix-pr-badge-state="fixing"]',
      );
      await expect(fixingSignal.locator('span')).toBeHidden();
      expect((await fixingSignal.boundingBox())!.width).toBeLessThanOrEqual(13);
      const fixingColor = await resolveColorToken(
        fixingBadge,
        '--agent-blue-500',
      );
      expect(mutedColor).not.toBe(fixingColor);
      await expect(fixingSignal).toHaveCSS('color', fixingColor);
      await expect(
        page
          .locator(`aside [data-web-shell-pr-badge] ${marker} span:visible`)
          .first(),
      ).toHaveText('2');
      if (mobile) {
        await badge.tap();
        const sheet = page.locator('[data-web-shell-session-action-sheet]');
        await expect(sheet).toContainText(/Watching/i);
        // Escape only reaches the drawer after the sheet has closed and handed
        // focus back to its trigger; while focus is still inside the closing
        // sheet the drawer keeps the key.
        await expect
          .poll(() =>
            sheet.evaluate((el) => el.contains(document.activeElement)),
          )
          .toBe(true);
        await page.keyboard.press('Escape');
        await expect(sheet).toHaveCount(0);
        await page.keyboard.press('Escape');
        await expect(
          page.getByRole('dialog', { name: 'Workspace sidebar' }),
        ).toHaveCount(0);
      } else {
        const details = await openPrDetailsByHover(page, badge);
        await expect(
          details.locator('[data-web-shell-session-pr-group="12346"]'),
        ).toContainText('Watching', { useInnerText: true });
        await expect(
          details
            .getByText('Watching', { exact: true })
            .filter({ visible: true }),
        ).toHaveCount(1);
        await closePrDetailsByMovingAway(page);
      }
      if (mobile) {
        await summary.click();
      } else {
        await openPrDetailsByHover(page, summary);
      }
      await expect(summary).toHaveAttribute('aria-expanded', 'true');
    });
  });
}

test.describe('narrow touch sidebar watch action sheet', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 320, height: 720 },
  });

  const variants: Array<{
    status: string;
    rowStatus: string;
    actionLabel?: string;
    checkedRecently?: boolean;
    lastCheck?: string | null;
    needsHuman?: Array<{ sha: string; at: string; text: string }>;
    fix?: { attempt: string | null; startedAt: string | null; fresh: boolean };
    failRefresh?: boolean;
  }> = [
    {
      status: 'watching',
      rowStatus: 'Watching',
      actionLabel: 'Watching',
      checkedRecently: true,
      lastCheck: '2026-12-16T06:00:00Z',
    },
    {
      status: 'fixing',
      rowStatus: 'Fixing',
      actionLabel: 'Fixing',
      checkedRecently: true,
      lastCheck: '2026-12-16T06:00:00Z',
      fix: { attempt: '0123456789ab', startedAt: null, fresh: true },
    },
    {
      status: 'retrying',
      rowStatus: 'Retry due',
      actionLabel: 'Retrying',
      checkedRecently: true,
      lastCheck: '2026-12-16T06:00:00Z',
      fix: { attempt: null, startedAt: null, fresh: false },
    },
    {
      status: 'needsHuman',
      rowStatus: 'Human 2',
      actionLabel: 'Needs you (2)',
      checkedRecently: true,
      lastCheck: '2026-12-16T06:00:00Z',
      needsHuman: [1, 2].map((n) => ({
        sha: 'a'.repeat(40),
        at: '2026-12-16T06:00:00Z',
        text: `Question ${n}`,
      })),
    },
    {
      status: 'overdue',
      rowStatus: 'Overdue',
      checkedRecently: false,
      lastCheck: '2026-12-12T06:00:00Z',
    },
    {
      status: 'pending',
      rowStatus: 'First check',
      checkedRecently: false,
      lastCheck: null,
    },
    {
      status: 'unknown',
      rowStatus: 'Watch refresh failed; status may be stale',
      failRefresh: true,
    },
  ];

  for (const variant of variants) {
    test(`reveals ${variant.status} status after tapping the compact badge`, async ({
      page,
      baseURL,
    }) => {
      const sessionId = `watch-${variant.status}`;
      const workspaceCwd = '/tmp/session-watch';
      const observedAt = '2026-12-16T06:00:00Z';
      const url = 'https://github.com/example/repo/pull/12345';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId,
        displayName: `Watch ${variant.status}`,
        sessions: [
          {
            sessionId,
            workspaceCwd,
            displayName: `Watch ${variant.status}`,
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [{ number: 12345, url, state: 'open' }],
          },
        ],
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_live_state',
            'workspace_session_metadata',
            'workspace_qualified_rest_core',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(baseURL),
      });
      await page.route('**/autofix-pr/watches', (route) =>
        variant.failRefresh
          ? route.fulfill({ status: 503, body: 'unavailable' })
          : route.fulfill({
              json: {
                available: true,
                root: workspaceCwd,
                watches: [
                  {
                    pr: 12345,
                    repo: 'example/repo',
                    host: 'github.com',
                    url,
                    session: sessionId,
                    stopped: null,
                    ended: null,
                    checkedRecently: variant.checkedRecently ?? true,
                    lastCheck:
                      variant.lastCheck === undefined
                        ? observedAt
                        : variant.lastCheck,
                    watch: { every: 2, reply: true, instructions: '' },
                    needsHuman: variant.needsHuman ?? [],
                    fix: variant.fix ?? null,
                  },
                ],
              },
            }),
      );
      await page.goto(`/session/${sessionId}?lang=en`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      await page.getByRole('button', { name: 'Toggle menu' }).tap();
      const badge = page
        .locator('aside [data-web-shell-pr-badge]:visible')
        .first();
      const signal = badge.locator(
        `[data-autofix-pr-badge-state="${variant.status}"]`,
      );
      await expect(signal.locator('svg')).toBeVisible();
      if (variant.status === 'needsHuman') {
        await expect(signal.locator('span')).toHaveText('2');
      } else {
        await expect(signal.locator('span')).toBeHidden();
        expect((await signal.boundingBox())!.width).toBeLessThanOrEqual(13);
      }
      await badge.tap();
      const sheet = page.locator('[data-web-shell-session-action-sheet]');
      await expect(sheet).toBeVisible();
      const watchStatusRow = sheet.locator(
        '[data-web-shell-session-watch-status]',
      );
      await expect(watchStatusRow).toBeVisible();
      await expect(watchStatusRow).toHaveText(variant.rowStatus);
      expect(
        await watchStatusRow.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      if (variant.actionLabel) {
        await expect(
          sheet.locator('[data-testid="autofix-pr-action"]'),
        ).toContainText(variant.actionLabel);
      }
    });
  }
});

test.describe('narrow touch multi-state and locale fit', () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 320, height: 720 },
  });

  for (const variant of [
    {
      name: 'watching EN',
      lang: 'en',
      status: 'watching',
      expectedText: 'Watch',
      expectedAria: /Watch/i,
      watch: { checkedRecently: true, lastCheck: '2026-12-12T06:00:00Z' },
    },
    {
      name: 'watching RU',
      lang: 'ru',
      status: 'watching',
      expectedText: 'Слеж.',
      expectedAria: /Слеж\./,
      watch: { checkedRecently: true, lastCheck: '2026-12-12T06:00:00Z' },
    },
    {
      name: 'pending AR RTL',
      lang: 'ar',
      status: 'pending',
      expectedText: 'انتظار',
      expectedAria: /انتظار/,
      watch: { checkedRecently: false, lastCheck: null },
    },
    {
      name: 'refresh failure EN',
      lang: 'en',
      status: 'unknown',
      expectedText: 'N/A',
      expectedAria: /N\/A.*Watch refresh failed/i,
      failRefresh: true,
    },
  ]) {
    test(`keeps ${variant.name} compact header readable without overflow`, async ({
      page,
      baseURL,
    }) => {
      const sessionId = 'watch-narrow-fit';
      const workspaceCwd = '/tmp/session-watch';
      const observedAt = new Date().toISOString();
      const url = 'https://github.com/example/repo/pull/12345';
      const scenario = createWebShellDaemonScenario({
        workspaceCwd,
        sessionId,
        displayName: 'Watch visibility',
        sessions: [
          {
            sessionId,
            workspaceCwd,
            displayName: 'Watch visibility',
            clientCount: 1,
            hasActivePrompt: false,
            updatedAt: observedAt,
            prs: [
              {
                number: 12345,
                url,
                state: 'open',
                activity: {
                  observedAt,
                  commentsObservedAt: observedAt,
                  headSha: 'a'.repeat(40),
                  checks: 'failing',
                  failingChecks: ['CI'],
                },
              },
            ],
          },
        ],
        capabilities: {
          features: [
            'session_events',
            'session_source_metadata',
            'workspace_session_live_state',
            'workspace_session_metadata',
            'workspace_qualified_rest_core',
            'autofix_pr_watches',
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(baseURL),
      });
      await page.route('**/autofix-pr/watches', (route) =>
        variant.failRefresh
          ? route.fulfill({ status: 503, body: 'unavailable' })
          : route.fulfill({
              json: {
                available: true,
                root: workspaceCwd,
                watches: [
                  {
                    pr: 12345,
                    repo: 'example/repo',
                    host: 'github.com',
                    url,
                    session: sessionId,
                    stopped: null,
                    ended: null,
                    checkedRecently: variant.watch!.checkedRecently,
                    lastCheck: variant.watch!.lastCheck,
                    watch: { every: 2, reply: true, instructions: '' },
                    needsHuman: [],
                    fix: null,
                  },
                ],
              },
            }),
      );
      await page.goto(`/session/${sessionId}?lang=${variant.lang}`);
      await daemon.sse.waitForConnection(sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const summary = page.locator('[data-web-shell-session-pr-summary]');
      const marker = `[data-autofix-pr-badge-state="${variant.status}"]`;
      await expect(summary.locator(marker)).toHaveText(variant.expectedText);
      await expect(summary.locator(`${marker} span`)).toBeHidden();
      await expect(summary).toHaveAccessibleName(variant.expectedAria);
      await expectCompactWatch(summary, variant.lang === 'ar');
      for (const target of [summary, page.getByTestId('chat-context-header')]) {
        await expect(target).toBeInViewport({ ratio: 1 });
        expect(
          await target.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
      }
    });
  }
});

test.describe('Event Inbox compact PR badge watch scoping', () => {
  test.use({ viewport: { width: 1360, height: 860 } });

  test('keeps visible Watch labels in Event Inbox cards and side pane', async ({
    page,
    baseURL,
  }) => {
    const workspaceCwd = '/tmp/event-inbox-watch-scoping';
    const observedAt = new Date().toISOString();
    const prUrl = 'https://github.com/example/repo/pull/20433';
    const scenario = createWebShellDaemonScenario({
      workspaceCwd,
      sessionId: 'baseline-session',
      displayName: 'Baseline chat',
      sessions: [
        {
          sessionId: 'pr-watch-inbox-session',
          displayName: 'PR #20433 CI triage',
          hasActivePrompt: false,
          workspaceCwd,
          clientCount: 1,
          updatedAt: observedAt,
          prs: [
            {
              number: 20433,
              url: prUrl,
              state: 'open',
              activity: {
                observedAt,
                checks: 'failing',
                failingChecksTotal: 1,
              },
            },
          ],
        },
        {
          sessionId: 'baseline-session',
          displayName: 'Baseline chat',
          hasActivePrompt: false,
          workspaceCwd,
          clientCount: 1,
          updatedAt: observedAt,
        },
      ],
      capabilities: {
        features: [
          'session_events',
          'session_source_metadata',
          'workspace_session_live_state',
          'session_archive',
          'workspace_session_metadata',
          'workspace_qualified_rest_core',
          'autofix_pr_watches',
        ],
      },
    });
    await installMockDaemon(page, scenario, { baseURL: String(baseURL) });
    await page.route('**/autofix-pr/watches', (route) =>
      route.fulfill({
        json: {
          available: true,
          root: workspaceCwd,
          watches: [
            {
              pr: 20433,
              repo: 'example/repo',
              host: 'github.com',
              url: prUrl,
              session: 'pr-watch-inbox-session',
              stopped: null,
              ended: null,
              checkedRecently: true,
              lastCheck: observedAt,
              watch: { every: 2, reply: true, instructions: '' },
              needsHuman: [],
              fix: null,
            },
          ],
        },
      }),
    );

    await page.goto('/event-inbox?lang=en');
    await expect(page.getByTestId('event-inbox-workbench')).toBeVisible();

    const card = page
      .locator(
        '[data-testid="event-inbox-card"][data-event-kind="pr_attention"]',
      )
      .first();
    await expect(card).toBeVisible();
    const cardWatchLabel = card.locator(
      '[data-web-shell-pr-badge] [data-autofix-pr-badge-state="watching"] > span',
    );
    await expect(cardWatchLabel).toBeVisible();
    await expect(cardWatchLabel).toHaveText('Watch');
    expect((await cardWatchLabel.boundingBox())!.width).toBeGreaterThanOrEqual(
      20,
    );

    await card.click();
    const sidePane = page.getByTestId('event-inbox-side-pane');
    await expect(sidePane).toBeVisible();
    const sidePaneWatchLabel = sidePane.locator(
      '[data-web-shell-pr-badge] [data-autofix-pr-badge-state="watching"] > span',
    );
    await expect(sidePaneWatchLabel).toBeVisible();
    await expect(sidePaneWatchLabel).toHaveText('Watch');
    expect(
      (await sidePaneWatchLabel.boundingBox())!.width,
    ).toBeGreaterThanOrEqual(20);
  });
});
