import { expect, test } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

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
      await expect(summary).toHaveAccessibleName(/CI/i);
      if (mobile)
        await expect(summary.locator('[data-pr-attention-dot]')).toBeVisible();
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
      await expect(
        page
          .locator(`aside [data-web-shell-pr-badge] ${marker} span:visible`)
          .first(),
      ).toHaveText('2');
      if (mobile) {
        await badge.tap();
        await expect(
          page.locator('[data-web-shell-session-action-sheet]'),
        ).toContainText(/Watching/i);
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
      } else {
        await badge.hover();
        await expect(page.getByRole('tooltip')).toContainText('Watching');
      }
      await summary.click();
      await expect(summary).toHaveAttribute('aria-expanded', 'true');
    });
  });
}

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
    test(`keeps ${variant.name} compact header readable without overflow @smoke`, async ({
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
      await expect(summary.locator(`${marker} svg`)).toBeVisible();
      await expect(summary.locator('[data-pr-attention-dot]')).toBeVisible();
      await expect(summary).toHaveAccessibleName(variant.expectedAria);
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
    });
  }
});
