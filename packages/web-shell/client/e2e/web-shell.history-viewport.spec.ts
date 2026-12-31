import { expect, test, type Locator } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  sessionUpdateEvent,
} from './utils/mockDaemon';

function recordEvent(record: number, text = `HISTORY ${record}`) {
  return {
    v: 1 as const,
    id: record + 10,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate:
          record % 2 ? 'agent_message_chunk' : 'user_message_chunk',
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': `record-${record}`,
          qwenTranscript: { sourceRecordIds: [`record-${record}`] },
        },
      },
    },
  };
}

async function readingAnchor(viewport: Locator) {
  return viewport.evaluate((root) => {
    const scroll = root.querySelector<HTMLElement>(
      '[data-web-shell-message-list]',
    )!;
    const top = scroll.getBoundingClientRect().top;
    const row = [
      ...root.querySelectorAll<HTMLElement>('[data-source-block-ids]'),
    ].find(
      (row) =>
        row.getBoundingClientRect().bottom > top &&
        row.getBoundingClientRect().top < top + scroll.clientHeight,
    )!;
    return {
      source: row.dataset.sourceBlockIds!.split(',')[0],
      rowKey: row.dataset.messageRowKey,
      offset: row.getBoundingClientRect().top - top,
    };
  });
}

async function historyScenario(
  page: import('@playwright/test').Page,
  baseURL: string | undefined,
  pageRecords: number,
  splitTools?: 'plain' | 'virtual' | 'reverse' | 'regroup',
  longPromptAt?: number,
) {
  await page.setViewportSize({ width: 1600, height: 900 });
  const count = pageRecords * 12;
  const sessionId = `history-navigation-${pageRecords}`;
  const event = (id: number) => {
    if (id === longPromptAt) {
      return recordEvent(id, 'Compare weekly totals.\n'.repeat(32));
    }
    const record = recordEvent(id, id >= count ? `LIVE ${id}` : undefined);
    if (splitTools === 'regroup') {
      // Four tools between each question and answer. The second page starts
      // inside a group that gets a new key when the first page returns.
      if (id >= count || id % 6 === 0 || id % 6 === 5) return record;
    } else if (splitTools === 'reverse') {
      // The second page begins with an intermediate answer to prompt 14.
      if (id === pageRecords || id === pageRecords + 2) {
        record.data.update.sessionUpdate = 'agent_message_chunk';
        return record;
      }
      if (id !== pageRecords - 1 && id !== pageRecords + 1) return record;
    } else if (!splitTools || id < count - 1 || id > count + 1) return record;
    return sessionUpdateEvent(
      {
        sessionUpdate: 'tool_call',
        toolCallId: `read-${id}`,
        toolName: 'read_file',
        status: 'completed',
        title: 'Read report.csv',
        kind: 'read',
        _meta: record.data.update._meta,
      },
      record.id,
    );
  };
  const live = Array.from(
    { length: splitTools === 'virtual' ? 240 : 40 },
    (_, index) => event(count + index),
  );
  const scenario = createWebShellDaemonScenario({ sessionId, events: live });
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const requests: Array<{ limit: number; anchored: boolean }> = [];
  let hold = splitTools === 'plain' || splitTools === 'virtual';
  let release: (() => void) | undefined;
  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (/\/session\/[^/]+\/(load|resume)$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          sessionId,
          workspaceCwd: scenario.workspaceCwd,
          attached: true,
          createdAt: new Date().toISOString(),
          hasActivePrompt: false,
          clientId: scenario.clientId,
          state: scenario.state,
          compactedReplay: live,
          liveJournal: [],
          lastEventId: count + live.length + 20,
          historyHasMore: true,
          historyAnchorRecordId: `record-${count}`,
        },
      });
    } else if (url.pathname.endsWith('/turn-index')) {
      const totalTurns = (count + live.length) / 2;
      const limit = Number(url.searchParams.get('limit'));
      const start = Number(
        url.searchParams.get('start') ?? Math.max(0, totalTurns - limit),
      );
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          snapshot: 'mock-snapshot',
          totalTurns,
          start,
          turns: Array.from(
            { length: Math.min(limit, totalTurns - start) },
            (_, index) => ({
              ordinal: start + index,
              turnId: `record-${2 * (start + index)}`,
              kind: 'prompt',
              label: `History ${start + index}`,
            }),
          ),
        },
      });
    } else if (url.pathname.endsWith('/transcript')) {
      const at = url.searchParams.get('atRecordId');
      const before = url.searchParams.get('beforeRecordId');
      const after = url.searchParams.get('afterRecordId');
      const cursor = url.searchParams.get('cursor');
      const backward = !!before || cursor?.startsWith('before:');
      const boundary = Number(
        (at ?? before ?? after ?? cursor)?.split(/[-:]/).at(-1),
      );
      const start = backward
        ? Math.max(0, boundary - pageRecords)
        : boundary + (after ? 1 : 0);
      const end = backward
        ? boundary
        : Math.min(count + live.length, start + pageRecords);
      requests.push({
        limit: Number(url.searchParams.get('limit')),
        anchored: !!at,
      });
      if (hold && !at)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      await route.fulfill({
        json: {
          v: 1,
          sessionId,
          events: Array.from({ length: end - start }, (_, index) =>
            event(start + index),
          ),
          hasMore: backward ? start > 0 : end < count + live.length,
          ...((backward ? start > 0 : end < count + live.length)
            ? { nextCursor: backward ? `before:${start}` : `after:${end}` }
            : {}),
          ...(at ? { targetRecordId: at, hasOlder: start > 0 } : {}),
        },
      });
    } else await route.fallback();
  });
  await page.goto(`/session/${sessionId}`);
  // CPU-throttled browser startup can exceed the transport's default 10s.
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: live.length }),
  );
  return {
    count,
    sessionId,
    daemon,
    requests,
    held: () => !!release,
    hold: () => {
      hold = true;
    },
    release: () => {
      hold = false;
      release?.();
      release = undefined;
    },
  };
}

test('fills a short replay across metadata-only history pages without scrolling @smoke', async ({
  page,
  baseURL,
}) => {
  const sessionId = 'sparse-history';
  const events = [recordEvent(66, 'Latest question')];
  const scenario = createWebShellDaemonScenario({ sessionId, events });
  scenario.capabilities.features.push('session_transcript_pagination');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const boundaries: number[] = [];
  const pageStarts = new Map([
    [66, 26],
    [26, 12],
    [12, 7],
  ]);
  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith(`/session/${sessionId}/load`)) {
      await route.fulfill({
        json: {
          sessionId,
          workspaceCwd: scenario.workspaceCwd,
          attached: true,
          clientId: scenario.clientId,
          createdAt: new Date().toISOString(),
          state: scenario.state,
          compactedReplay: events,
          liveJournal: [],
          lastEventId: events[0]!.id,
          historyHasMore: true,
        },
      });
      return;
    }
    const before = url.searchParams.get('beforeRecordId');
    if (!url.pathname.endsWith('/transcript') || !before) {
      await route.fallback();
      return;
    }
    const end = Number(before.slice('record-'.length));
    boundaries.push(end);
    const start = pageStarts.get(end);
    const older =
      start === undefined
        ? [recordEvent(4, 'Earlier question'), recordEvent(5, 'Earlier answer')]
        : Array.from({ length: end - start }, (_, i) => {
            const event = recordEvent(start + i, '');
            event.data.update.sessionUpdate = 'agent_message_chunk';
            Object.assign(event.data.update._meta, {
              timing: { kind: 'request', durationMs: 100 },
            });
            return event;
          });
    await route.fulfill({
      json: { v: 1, sessionId, events: older, hasMore: start !== undefined },
    });
  });
  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 1 }));
  const list = page.locator('[data-web-shell-message-list]');
  await expect(
    list.getByText('Earlier question', { exact: true }),
  ).toBeInViewport();
  await expect(
    list.getByText('Latest question', { exact: true }),
  ).toBeInViewport();
  await expect(list).toContainText(
    /Earlier question.*Earlier answer.*Latest question/s,
  );
  expect(boundaries).toEqual([66, 26, 12, 7]);
});

test('transcript keeps native arrow scrolling and selection until typing focuses the composer', async ({
  page,
  baseURL,
}) => {
  const { count } = await historyScenario(page, baseURL, 16);
  const list = page.locator('[data-web-shell-message-list]');
  const text = list.getByText(`LIVE ${count + 37}`, { exact: true });
  await text.evaluate(() => {
    // Mirror the VS Code companion's selection-preserving copy workaround.
    const root = document.getElementById('root')!;
    root.tabIndex = -1;
    document.addEventListener(
      'pointerdown',
      () => root.focus({ preventScroll: true }),
      true,
    );
  });
  await text.click();
  await expect(list).toBeFocused();
  const scrollTop = () => list.evaluate((el) => el.scrollTop);
  const start = await scrollTop();
  await page.keyboard.press('ArrowUp');
  await expect.poll(scrollTop).toBeLessThan(start);
  expect(await list.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe(
    'none',
  );
  const above = await scrollTop();
  await page.keyboard.press('ArrowDown');
  await expect.poll(scrollTop).toBeGreaterThan(above);

  await text.dblclick({ position: { x: 5, y: 5 } });
  await expect(list).toBeFocused();
  expect(
    await page.evaluate(() => window.getSelection()?.toString()),
  ).toContain('LIVE');

  await page.keyboard.press('x');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toBeFocused();
  await expect(editor).toHaveText('x');
});

test('continuous history prefetches one page at a time without displaying it', async ({
  page,
  baseURL,
}) => {
  const { count, requests } = await historyScenario(page, baseURL, 16);
  const scroll = page.locator('[data-web-shell-message-list]');
  await expect(page.locator('[data-global-turn-navigation]')).toBeVisible();
  await expect(
    page.getByText(
      /Historical snapshot|历史快照|Open earlier history|打开更早历史/,
    ),
  ).toHaveCount(0);
  await expect.poll(() => requests).toEqual([{ anchored: false, limit: 100 }]);
  await expect(scroll).not.toContainText('HISTORY');
  await scroll.hover();
  await page.mouse.wheel(0, -100000);
  await expect(scroll).toContainText(`HISTORY ${count - 1}`);
  await expect(scroll).not.toContainText(`HISTORY ${count - 17}`);
  await expect.poll(() => requests).toHaveLength(2);
  await expect(page.locator('[data-history-viewport="live"]')).toBeVisible();
});

function observeRowPosition(message: Locator) {
  return message.evaluateHandle((el) => {
    const row = el.closest<HTMLElement>('[data-message-row-key]')!;
    const root = row.closest('[data-web-shell-message-list]')!;
    const key = row.dataset.messageRowKey;
    const top = row.getBoundingClientRect().top;
    let peak = 0;
    let frame = 0;
    function sample() {
      const anchor = Array.from(
        root.querySelectorAll<HTMLElement>('[data-message-row-key]'),
      ).find((item) => item.dataset.messageRowKey === key);
      peak = anchor
        ? Math.max(peak, Math.abs(anchor.getBoundingClientRect().top - top))
        : Infinity;
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => {
      cancelAnimationFrame(frame);
      return peak;
    };
  });
}

for (const layout of ['plain', 'virtual'] as const) {
  test(`keeps the reading position when a page extends the first tool group in a ${layout} list`, async ({
    page,
    baseURL,
  }) => {
    const size = layout === 'virtual' ? 80 : 16;
    const { count, requests, release } = await historyScenario(
      page,
      baseURL,
      size,
      layout,
    );
    const list = page.locator('[data-web-shell-message-list]');
    const prompt = list.getByText(`LIVE ${count + 2}`, { exact: true });
    await expect.poll(() => requests.length).toBe(1);
    await expect
      .poll(() => list.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(160);
    if (layout === 'plain') {
      await list.evaluate((el) => {
        el.scrollTop = 120;
      });
      await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(120);
    }
    await list.hover();
    await page.mouse.wheel(0, -100000);
    await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0);
    await expect(prompt).toBeInViewport();
    const measure = await observeRowPosition(prompt);
    release();
    await expect.poll(() => requests.length).toBe(2);
    await expect(list).toContainText(`HISTORY ${count - 2}`);
    await expect(prompt).toBeInViewport();
    const peak = await measure.evaluate(async (stop) => {
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return stop();
    });
    expect(peak).toBeLessThanOrEqual(2);
    await page.mouse.wheel(0, -100000);
    await expect(list).toContainText(`HISTORY ${count - size - 1}`);
    await expect.poll(() => requests.length).toBe(3);
  });
}

test('keeps the answer below a long prompt still when scrolling down from the first timeline turn', async ({
  page,
  baseURL,
}) => {
  const fixture = await historyScenario(page, baseURL, 200, undefined, 198);
  const rail = page.locator('[data-global-turn-navigation]');
  await rail
    .locator('div')
    .first()
    .evaluate((el) => {
      el.scrollTop = 0;
    });
  await rail.locator('[data-turn-ordinal="0"]').click();
  const history = page.locator('[data-history-viewport="historical"]');
  const list = history.locator('[data-web-shell-message-list]');
  await expect(list).toContainText('HISTORY 0');
  await expect(list.getByRole('button', { name: 'Show more' })).toBeVisible();
  fixture.hold();
  await list.hover();
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight * 1.75;
  });
  await page.mouse.wheel(0, 60);
  await expect(history.locator('[role="status"]')).toBeVisible();
  expect(
    await list.evaluate(
      (el) => el.scrollHeight - el.clientHeight - el.scrollTop,
    ),
  ).toBeGreaterThan(200);
  await page.mouse.wheel(0, 100000);
  const answer = list.getByText('HISTORY 199', { exact: true });
  await expect(answer).toBeInViewport();
  const measure = await observeRowPosition(answer);
  fixture.release();
  await expect(history.locator('[role="status"]')).toHaveCount(0);
  await expect(list).toContainText('HISTORY 200');
  const peak = await measure.evaluate(async (stop) => {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return stop();
  });
  expect(peak).toBeLessThanOrEqual(2);
});

for (const [mode, size, answer] of [
  ['reverse', 16, 16],
  ['regroup', 200, 203],
] as const) {
  test(`keeps split steps in place without a locate flash when reversing direction across ${size}-record pages`, async ({
    page,
    baseURL,
  }) => {
    const fixture = await historyScenario(
      page,
      baseURL,
      size,
      mode,
      mode === 'reverse' ? 0 : undefined,
    );
    const rail = page.locator('[data-global-turn-navigation]');
    await rail
      .locator('div')
      .first()
      .evaluate((el) => {
        el.scrollTop = 0;
      });
    await rail.locator('[data-turn-ordinal="0"]').click();
    const history = page.locator('[data-history-viewport="historical"]');
    const list = history.locator('[data-web-shell-message-list]');
    await expect(list).toContainText(
      mode === 'reverse' ? 'Compare weekly totals.' : 'HISTORY 0',
    );
    await list.hover();
    for (let i = 1; i <= 5; i++) {
      fixture.hold();
      await page.mouse.wheel(0, 100000);
      await expect.poll(fixture.held).toBe(true);
      fixture.release();
      await expect(history.locator('[role="status"]')).toHaveCount(0);
    }
    fixture.hold();
    await page.mouse.wheel(0, -100000);
    await expect.poll(fixture.held).toBe(true);
    const step = list.getByText(`HISTORY ${answer}`, { exact: true });
    await expect(step).toBeInViewport();
    const measure = await observeRowPosition(step);
    const flashes = await list.evaluateHandle((el) => {
      let count = 0;
      el.addEventListener('animationstart', (event) => {
        if (
          event instanceof AnimationEvent &&
          event.animationName.includes('message-locate-flash')
        )
          count++;
      });
      return () => count;
    });
    fixture.release();
    await expect(history.locator('[role="status"]')).toHaveCount(0);
    await expect(history.locator('[role="alert"]')).toHaveCount(0);
    const peak = await measure.evaluate(async (stop) => {
      for (let i = 0; i < 10; i++) await new Promise(requestAnimationFrame);
      return stop();
    });
    expect.soft(await flashes.evaluate((read) => read())).toBe(0);
    expect(peak).toBeLessThanOrEqual(2);
    await page.mouse.wheel(0, -100000);
    await expect(list).toContainText(
      mode === 'reverse' ? 'Compare weekly totals.' : 'HISTORY 0',
    );
  });
}

for (const pageRecords of [16, 200]) {
  test(`global turn navigation preserves the reading row across bounded ${pageRecords}-record pages`, async ({
    page,
    baseURL,
  }) => {
    let restoreCPUThrottle: () => Promise<unknown> = async () => {};
    if (pageRecords === 200) {
      // 4x CPU throttling over a 2,400-record fixture ran at 75-91% of the
      // shared 60s budget and timed out on all 3 attempts on CI (#11736); the
      // 120s budget held on hosted runners but not on the loaded ECS pool —
      // on 2026-10-26 it timed out on all attempts of three unrelated PR runs
      // (40285903183, 40297391221, 40337428619), each 367/368 green otherwise.
      // The budget only moved because the throttle also covered the final
      // click-to-live phase, where it buys no realism and the 20s expect
      // window is what actually expires (#15697).
      test.setTimeout(300_000);
      const client = await page.context().newCDPSession(page);
      await client.send('Emulation.setCPUThrottlingRate', { rate: 4 });
      restoreCPUThrottle = () =>
        client.send('Emulation.setCPUThrottlingRate', { rate: 1 });
    }
    const fixture = await historyScenario(page, baseURL, pageRecords);
    const ordinal = (fixture.count - 2 * pageRecords) / 2;
    const rail = page.locator('[data-global-turn-navigation]');
    await expect(rail).toBeVisible();
    await rail
      .locator('div')
      .first()
      .evaluate((element, ordinal) => {
        const item = element.querySelector<HTMLElement>('[aria-setsize]')!;
        element.scrollTop =
          ordinal *
          (element.scrollHeight / Number(item.getAttribute('aria-setsize')));
      }, ordinal);
    await rail.locator(`[data-turn-ordinal="${ordinal}"]`).click();
    const viewport = page.locator('[data-history-viewport="historical"]');
    await expect(viewport).toBeVisible();
    await expect
      .poll(() => fixture.requests.filter((request) => request.anchored))
      .toEqual([{ anchored: true, limit: 200 }]);
    const scroll = viewport.locator('[data-web-shell-message-list]');
    await expect(scroll).toContainText(`HISTORY ${ordinal * 2}`);
    for (const direction of [
      'older',
      'older',
      'older',
      'older',
      'older',
      'older',
      'newer',
      'newer',
    ] as const) {
      await test.step(`scroll ${direction}`, async () => {
        fixture.hold();
        const previous = fixture.requests.length;
        await scroll.hover();
        await page.mouse.wheel(0, direction === 'older' ? -100000 : 100000);
        await expect
          .poll(() => fixture.requests.length)
          .toBeGreaterThan(previous);
        const anchor = await readingAnchor(viewport);
        const pill = viewport.locator('[role="status"]').locator('..');
        await expect(pill).toBeVisible();
        const row = viewport.locator('[data-web-shell-message-row]').first();
        const composer = page.locator('[data-web-shell-composer]');
        for (const content of [row, composer]) {
          await expect
            .poll(async () => {
              const pillBox = await pill.boundingBox();
              const contentBox = await content.boundingBox();
              if (!pillBox || !contentBox) return Infinity;
              return Math.abs(
                pillBox.x +
                  pillBox.width / 2 -
                  (contentBox.x + contentBox.width / 2),
              );
            })
            .toBeLessThanOrEqual(1);
        }
        fixture.release();
        await expect(viewport.locator('[role="status"]')).toHaveCount(0);
        await expect(viewport.locator('[role="alert"]')).toHaveCount(0);
        await expect
          .poll(async () => {
            return viewport.evaluate((root, anchor) => {
              const scroll = root.querySelector<HTMLElement>(
                '[data-web-shell-message-list]',
              )!;
              const row = [
                ...root.querySelectorAll<HTMLElement>('[data-message-row-key]'),
              ].find((row) => row.dataset.messageRowKey === anchor.rowKey);
              return row
                ? Math.abs(
                    row.getBoundingClientRect().top -
                      scroll.getBoundingClientRect().top -
                      anchor.offset,
                  )
                : Number.MAX_VALUE;
            }, anchor);
          })
          .toBeLessThanOrEqual(2);
      });
    }
    await expect(rail).toBeVisible();
    const anchor = await readingAnchor(viewport);
    await fixture.daemon.sendEvent({
      ...recordEvent(fixture.count + 41, 'BACKGROUND LIVE answer'),
      id: fixture.count + 100,
    });
    await page.waitForTimeout(250);
    expect(await readingAnchor(viewport)).toEqual(anchor);
    await expect(viewport).not.toContainText('BACKGROUND LIVE answer');
    // The live locator matches nothing until React commits the returnToLive()
    // transition, so the assertion below carries its own window.
    await restoreCPUThrottle();
    await page
      .getByRole('button', { name: /Scroll to bottom|回到底部/ })
      .click();
    const liveViewport = page.locator('[data-history-viewport="live"]');
    // Only the throttled iteration raises the test budget to 300s, so only it
    // can afford the 120s window. The 16-record iteration keeps Playwright's
    // 60s budget and must stay inside it (#15697).
    await expect(liveViewport).toContainText('BACKGROUND LIVE answer', {
      timeout: pageRecords === 200 ? 120_000 : undefined,
    });
  });
}
