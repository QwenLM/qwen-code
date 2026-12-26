import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const TURNS = 45;
const LIVE_START = 36;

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

test('bookmarks toggle from turn previews and messages, mark chapters, and jump to bookmarked turns @smoke', async ({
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

  // Collapsed first chapter carries bookmark state.
  const firstChapter = rail.locator('[data-turn-chapter="turn-0"]');
  await expect(firstChapter).toHaveAttribute(
    'data-chapter-has-bookmark',
    'true',
  );

  const unloadedOrdinal = LIVE_START - 1;
  const unloadedTurnId = `turn-${unloadedOrdinal}`;
  const historicalMarker = rail.locator(
    `[data-turn-ordinal="${unloadedOrdinal}"]`,
  );
  await historicalMarker.hover();
  const turnPreview = page.getByRole('dialog', {
    name: `Question for turn ${unloadedOrdinal}`,
  });
  const previewBookmark = turnPreview.getByRole('button', { name: 'Bookmark' });
  await expect(previewBookmark).toHaveAttribute('aria-pressed', 'false');
  const bookmarkBounds = (await previewBookmark.boundingBox())!;
  await page.mouse.move(
    bookmarkBounds.x + bookmarkBounds.width / 2,
    bookmarkBounds.y + bookmarkBounds.height / 2,
    { steps: 8 },
  );
  await previewBookmark.click();
  await expect(previewBookmark).toHaveAttribute('aria-pressed', 'true');
  await expect(historicalMarker).toHaveAttribute(
    'data-turn-bookmarked',
    'true',
  );
  await expect.poll(() => bookmarkedTurnIds.has(unloadedTurnId)).toBe(true);
  await previewBookmark.click();
  await expect(previewBookmark).toHaveAttribute('aria-pressed', 'false');
  await expect.poll(() => bookmarkedTurnIds.has(unloadedTurnId)).toBe(false);
  expect(anchoredRequests).toEqual([]);
  await expect(historicalMarker).not.toHaveAttribute('data-turn-bookmarked');

  await page.mouse.move(0, 0);
  await expect(turnPreview).toBeHidden();
  await historicalMarker.focus();
  await historicalMarker.press('Enter');
  await expect(previewBookmark).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(turnPreview).toBeHidden();
  await expect(historicalMarker).toBeFocused();

  await historicalMarker.press('Enter');
  await expect(previewBookmark).toBeFocused();
  await page.setViewportSize({ width: 390, height: 800 });
  await expect(rail).toBeHidden();
  await expect(turnPreview).toBeHidden();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(rail).toBeVisible();
  await expect(turnPreview).toBeHidden();

  // Toggle bookmark from a live user message in the conversation stream.
  const lastToggle = page.locator('[data-message-bookmark-toggle]').last();
  await lastToggle.click({ force: true });
  await expect(lastToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(lastToggle).toHaveAttribute('data-bookmarked', 'true');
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

  // Open collapsed first chapter preview, filter to bookmarked turns only, and jump to turn 6.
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
  const bookmarkedRow = chapterPreview.locator(
    '[data-chapter-turn-ordinal="6"]',
  );
  await expect(bookmarkedRow).toContainText('Question for turn 6');
  await bookmarkedRow.click();

  await expect(chapterPreview).toBeHidden();
  await expect.poll(() => anchoredRequests).toContain('turn-6');
  await expect(
    page.locator('[data-history-viewport="historical"]'),
  ).toBeVisible();
  await expect(page.getByText('Question for turn 6').first()).toBeVisible();

  // Unbookmark turn 6 from the historical user message and verify its rail mark clears.
  const historicalToggle = page
    .locator('[data-message-bookmark-toggle]')
    .first();
  await expect(historicalToggle).toHaveAttribute('aria-pressed', 'true');
  await historicalToggle.click({ force: true });
  await expect(historicalToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(rail.locator('[data-turn-ordinal="6"]')).not.toHaveAttribute(
    'data-turn-bookmarked',
    'true',
  );

  await rail.locator('[data-turn-ordinal="7"]').click();
  await expect.poll(() => anchoredRequests.at(-1)).toBe('turn-7');
  await expect(
    page.locator(
      '[data-history-viewport="historical"] [data-web-shell-message-list]',
    ),
  ).toContainText('Question for turn 7');
});

test('wraps CJK text and long paths cleanly in single-turn previews without splitting English words', async ({
  page,
  baseURL,
}) => {
  const cjkPathLabel =
    '读取"/mnt/workspace/.dataworks/proactive/recommendations/index.md"并更新';
  const cjkDetail =
    '引用页面已复核；5 条推荐均未过期，也没有新的实质工作可以新增。接下来执行完整重建、原子替换、校验与回读。';
  const englishLabel =
    'Fix reconnect snapshot loss when switching workspaces in the sidebar';

  await page.setViewportSize({ width: 1440, height: 900 });
  const sessionId = 'turn-preview-wrapping-e2e';
  const count = 12;
  const cjkOrdinal = 5;
  const englishOrdinal = 6;
  const events = Array.from({ length: count }, (_, idx) => {
    const label =
      idx === cjkOrdinal
        ? cjkPathLabel
        : idx === englishOrdinal
          ? englishLabel
          : `Question for turn ${idx}`;
    const detail = idx === cjkOrdinal ? cjkDetail : `Answer for turn ${idx}`;
    return [recordEvent(idx, false, label), recordEvent(idx, true, detail)];
  }).flat();

  const scenario = createWebShellDaemonScenario({ sessionId, events });
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });

  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/turn-index')) {
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          snapshot: 'mock-wrapping-snapshot',
          totalTurns: count,
          start: 0,
          turns: Array.from({ length: count }, (_, ordinal) => ({
            ordinal,
            turnId: `turn-${ordinal}`,
            kind: 'prompt',
            timestamp: '2026-12-24T08:00:00.000Z',
            label:
              ordinal === cjkOrdinal
                ? cjkPathLabel
                : ordinal === englishOrdinal
                  ? englishLabel
                  : `Question for turn ${ordinal}`,
            detail:
              ordinal === cjkOrdinal ? cjkDetail : `Answer for turn ${ordinal}`,
          })),
          bookmarks: [],
        },
      });
      return;
    }
    await route.fallback();
  });

  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: events.length }),
  );

  const rail = page.locator('[data-global-turn-navigation]');
  await expect(rail).toBeVisible();

  const measureRenderedLines = (element: HTMLElement) => {
    const range = document.createRange();
    const lines: string[] = [];
    let currentY: number | null = null;
    let currentText = '';
    const walk = (node: Node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent ?? '';
        for (let i = 0; i < text.length; i++) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const rect = range.getBoundingClientRect();
          const y = Math.round(rect.top);
          if (currentY === null) currentY = y;
          if (Math.abs(y - currentY) > 3) {
            lines.push(currentText);
            currentText = text[i]!;
            currentY = y;
          } else {
            currentText += text[i]!;
          }
        }
      } else {
        for (const child of node.childNodes) walk(child);
      }
    };
    walk(element);
    if (currentText) lines.push(currentText);
    return {
      lines,
      textContent: element.textContent,
      scrollWidth: element.scrollWidth,
      clientWidth: element.clientWidth,
    };
  };

  await rail.locator(`[data-turn-ordinal="${cjkOrdinal}"]`).hover();
  const cjkPreview = page.getByRole('dialog', { name: cjkPathLabel });
  await expect(cjkPreview).toBeVisible();
  const cjkTitleSpan = cjkPreview.locator(
    'button:not([aria-label="Bookmark"]) > span',
  );
  const cjkResult = await cjkTitleSpan.evaluate(measureRenderedLines);
  expect(cjkResult.textContent).toBe(cjkPathLabel);
  expect(cjkResult.scrollWidth).toBeLessThanOrEqual(cjkResult.clientWidth + 1);
  expect(cjkResult.lines.length).toBeGreaterThanOrEqual(2);
  expect(cjkResult.lines[0]).toMatch(/^读取"\/mnt\/workspace\//);

  await rail.locator(`[data-turn-ordinal="${englishOrdinal}"]`).hover();
  const englishPreview = page.getByRole('dialog', { name: englishLabel });
  await expect(englishPreview).toBeVisible();
  const englishTitleSpan = englishPreview.locator(
    'button:not([aria-label="Bookmark"]) > span',
  );
  const englishResult = await englishTitleSpan.evaluate(measureRenderedLines);
  expect(englishResult.textContent).toBe(englishLabel);
  expect(englishResult.lines.length).toBe(2);
  expect(englishResult.lines[0]).toMatch(/\s$/);
});
