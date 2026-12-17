import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const TURNS = 45;
const LIVE_START = 35;

function recordEvent(turnIndex: number, isAssistant: boolean, text: string) {
  const recordId = isAssistant ? `reply-${turnIndex}` : `turn-${turnIndex}`;
  return {
    v: 1 as const,
    id: turnIndex * 2 + (isAssistant ? 2 : 1) + 10,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: isAssistant
          ? 'agent_message_chunk'
          : 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': recordId,
          qwenTranscript: { sourceRecordIds: [recordId] },
        },
      },
    },
  };
}

test('bookmarks toggle from messages, tint collapsed chapters, filter chapter previews, and jump via overview popover', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  const sessionId = 'turn-bookmarks-e2e';
  const live = Array.from({ length: TURNS - LIVE_START }, (_, offset) => {
    const turn = LIVE_START + offset;
    return [
      recordEvent(turn, false, `Question for turn ${turn}`),
      recordEvent(turn, true, `Answer for turn ${turn}`),
    ];
  }).flat();

  const chapters = [
    {
      start: 0,
      endExclusive: 20,
      firstTurnId: 'turn-0',
      lastTurnId: 'turn-19',
      startTime: '2026-12-08T09:00:00.000Z',
      endTime: '2026-12-08T11:30:00.000Z',
      closed: true,
    },
    {
      start: 20,
      endExclusive: 35,
      firstTurnId: 'turn-20',
      lastTurnId: 'turn-34',
      startTime: '2026-12-09T14:00:00.000Z',
      endTime: '2026-12-09T16:45:00.000Z',
      closed: true,
    },
    {
      start: 35,
      endExclusive: TURNS,
      firstTurnId: 'turn-35',
      lastTurnId: `turn-${TURNS - 1}`,
      startTime: '2026-12-10T10:00:00.000Z',
      endTime: '2026-12-10T11:15:00.000Z',
      closed: false,
    },
  ];

  const bookmarkedTurnIds = new Set<string>(['turn-6']);
  const buildBookmarks = () =>
    [...bookmarkedTurnIds]
      .map((turnId) => {
        const ordinal = Number(turnId.replace('turn-', ''));
        return {
          turnId,
          ordinal,
          label: `Question for turn ${ordinal}`,
          timestamp:
            ordinal < 20
              ? '2026-12-08T10:15:00.000Z'
              : ordinal < 35
                ? '2026-12-09T15:10:00.000Z'
                : '2026-12-10T10:45:00.000Z',
          createdAt: '2026-12-10T11:20:00.000Z',
        };
      })
      .sort((a, b) => a.ordinal - b.ordinal);

  const scenario = createWebShellDaemonScenario({ sessionId, events: live });
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const anchoredRequests: string[] = [];

  await page.route(`${baseURL}/**`, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.pathname.endsWith('/turn-index')) {
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const startParam = url.searchParams.get('start');
      const start =
        startParam !== null ? Number(startParam) : Math.max(0, TURNS - limit);
      const count = Math.min(limit, TURNS - start);
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          snapshot: 'mock-bookmark-snapshot',
          totalTurns: TURNS,
          start,
          turns: Array.from({ length: count }, (_, idx) => {
            const ordinal = start + idx;
            return {
              ordinal,
              turnId: `turn-${ordinal}`,
              kind: 'prompt',
              timestamp:
                ordinal < 20
                  ? '2026-12-08T10:15:00.000Z'
                  : ordinal < 35
                    ? '2026-12-09T15:10:00.000Z'
                    : '2026-12-10T10:45:00.000Z',
              label: `Question for turn ${ordinal}`,
              detail: `Answer for turn ${ordinal}`,
            };
          }),
          ...(startParam === null && url.searchParams.get('chapterTimeZone')
            ? { chapters }
            : {}),
          ...(startParam === null &&
          url.searchParams.get('includeBookmarks') === '1'
            ? { bookmarks: buildBookmarks() }
            : {}),
        },
      });
      return;
    }

    if (url.pathname.endsWith(`/session/${sessionId}/turn-chapter-title`)) {
      await route.fulfill({ json: { title: 'API Contract Setup' } });
      return;
    }

    const bookmarkMatch = url.pathname.match(
      new RegExp(`/session/${sessionId}/bookmarks/([^/]+)$`),
    );
    if (bookmarkMatch) {
      const turnId = decodeURIComponent(bookmarkMatch[1]!);
      if (req.method() === 'PUT') {
        bookmarkedTurnIds.add(turnId);
        await route.fulfill({ json: { bookmarks: buildBookmarks() } });
        return;
      }
      if (req.method() === 'DELETE') {
        bookmarkedTurnIds.delete(turnId);
        await route.fulfill({ json: { bookmarks: buildBookmarks() } });
        return;
      }
    }

    if (
      url.pathname.endsWith(`/session/${sessionId}/transcript`) &&
      url.searchParams.get('atRecordId')
    ) {
      const atRecordId = url.searchParams.get('atRecordId')!;
      anchoredRequests.push(atRecordId);
      const targetOrdinal = Number(atRecordId.replace('turn-', ''));
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          events: [
            recordEvent(
              targetOrdinal,
              false,
              `Question for turn ${targetOrdinal}`,
            ),
            recordEvent(
              targetOrdinal,
              true,
              `Answer for turn ${targetOrdinal}`,
            ),
          ],
          hasMore: false,
          hasOlder: targetOrdinal > 0,
          targetRecordId: atRecordId,
          startTime: '2026-12-08T09:00:00.000Z',
          lastUpdated: '2026-12-10T11:15:00.000Z',
        },
      });
      return;
    }

    await route.fallback();
  });

  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: live.length }),
  );

  const rail = page.locator('[data-global-turn-navigation]');
  await expect(rail).toBeVisible();

  // Collapsed first chapter carries bookmark state; bookmarks overview button shows badge 1.
  const firstChapter = rail.locator('[data-turn-chapter="turn-0"]');
  await expect(firstChapter).toHaveAttribute(
    'data-chapter-has-bookmark',
    'true',
  );
  const overviewTrigger = rail.locator('[data-turn-bookmarks-trigger]');
  await expect(overviewTrigger).toBeVisible();
  await expect(overviewTrigger).toHaveText('1');

  // Toggle bookmark from a live user message in the conversation stream.
  const lastToggle = page.locator('[data-message-bookmark-toggle]').last();
  await lastToggle.click({ force: true });
  await expect(lastToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(lastToggle).toHaveAttribute('data-bookmarked', 'true');
  await expect(overviewTrigger).toHaveText('2');
  const lastRailButton = rail.locator(`[data-turn-ordinal="${TURNS - 1}"]`);
  await expect(lastRailButton).toHaveAttribute('data-turn-bookmarked', 'true');

  // Verify Plan A visual contracts in Chromium:
  // 1) Bookmarked message row keeps the amber bookmark button visible at rest while siblings stay hidden.
  const expectedAmber = await page.evaluate(() =>
    document.querySelector('[data-web-shell-root].dark')
      ? 'rgb(245, 158, 11)'
      : 'rgb(217, 119, 6)',
  );
  await lastToggle.evaluate((button) => (button as HTMLElement).blur());
  await page.mouse.move(0, 0);
  await expect
    .poll(async () =>
      lastToggle.evaluate((button) => {
        const actions = button.closest('[data-message-chat-actions]');
        const copy = actions?.querySelector(
          'button:not([data-message-bookmark-toggle])',
        );
        return {
          actionsOpacity: actions ? getComputedStyle(actions).opacity : null,
          bookmarkColor: getComputedStyle(button).color,
          copyOpacity: copy ? getComputedStyle(copy).opacity : null,
        };
      }),
    )
    .toEqual({
      actionsOpacity: '1',
      bookmarkColor: expectedAmber,
      copyOpacity: '0',
    });

  // 2) Bookmarked rail tick uses an undistorted circular amber dot and expands via width (22px) on hover.
  await lastRailButton.hover();
  await expect
    .poll(async () =>
      lastRailButton.evaluate((button) => {
        const bar = button.firstElementChild
          ?.firstElementChild as HTMLElement | null;
        const dot = button.firstElementChild
          ?.lastElementChild as HTMLElement | null;
        const dotRect = dot?.getBoundingClientRect();
        return {
          barWidth: bar ? Math.round(bar.getBoundingClientRect().width) : 0,
          barColor: bar ? getComputedStyle(bar).backgroundColor : null,
          dotSquare:
            dotRect !== undefined &&
            Math.abs(dotRect.width - dotRect.height) < 0.5 &&
            dotRect.width >= 3 &&
            dotRect.width <= 4,
        };
      }),
    )
    .toEqual({
      barWidth: 22,
      barColor: expectedAmber,
      dotSquare: true,
    });

  // 3) Collapsed bookmarked chapter keeps 3 stack children with bar 1 amber and bar 2 gray.
  await firstChapter.hover();
  await expect
    .poll(async () =>
      firstChapter.evaluate((button) => {
        const stack = button.firstElementChild;
        const bar1 = button.querySelector('[data-chapter-primary-bar]');
        const bar2 = stack?.children[1];
        return {
          childCount: stack?.children.length ?? 0,
          bar1Bg: bar1 ? getComputedStyle(bar1).backgroundColor : null,
          bar2IsAmber:
            bar2 !== undefined &&
            getComputedStyle(bar2).backgroundColor ===
              (bar1 ? getComputedStyle(bar1).backgroundColor : null),
        };
      }),
    )
    .toEqual({
      childCount: 3,
      bar1Bg: expectedAmber,
      bar2IsAmber: false,
    });
  await page.mouse.move(0, 0);

  // Open collapsed first chapter preview, filter to bookmarked turns only, verify turn-6 appears.
  await firstChapter.focus();
  await page.keyboard.press('Enter');
  const chapterPreview = page.locator('[data-turn-chapter-preview]');
  await expect(chapterPreview).toBeVisible();
  const filterPill = chapterPreview.locator('[data-chapter-bookmark-filter]');
  await expect(filterPill).toBeVisible();
  await filterPill.click();
  await expect(
    chapterPreview.locator('[data-chapter-turn-ordinal]'),
  ).toHaveCount(1);
  await expect(
    chapterPreview.locator('[data-chapter-turn-ordinal="6"]'),
  ).toContainText('Question for turn 6');
  await page.keyboard.press('Escape');
  await expect(chapterPreview).toBeHidden();

  // Open cross-chapter bookmarks overview popover and jump to historical bookmarked turn 6.
  await overviewTrigger.click();
  const overviewPopover = page.locator('[data-turn-bookmarks-popover]');
  await expect(overviewPopover).toBeVisible();
  await expect(overviewPopover).toContainText('Question for turn 6');
  await expect(overviewPopover).toContainText(`Question for turn ${TURNS - 1}`);
  await overviewPopover.locator('[data-bookmark-turn-ordinal="6"]').click();

  await expect(overviewPopover).toBeHidden();
  await expect.poll(() => anchoredRequests).toContain('turn-6');
  await expect(
    page.locator('[data-history-viewport="historical"]'),
  ).toBeVisible();
  await expect(page.getByText('Question for turn 6').first()).toBeVisible();

  // Remove both bookmarks via the overview popover and confirm trigger disappears.
  await overviewTrigger.click();
  await expect(overviewPopover).toBeVisible();
  await overviewPopover.locator('[data-bookmark-remove-turn="turn-6"]').click();
  await expect(overviewTrigger).toHaveText('1');
  await overviewPopover
    .locator(`[data-bookmark-remove-turn="turn-${TURNS - 1}"]`)
    .click();
  await expect(overviewTrigger).toBeHidden();
});
