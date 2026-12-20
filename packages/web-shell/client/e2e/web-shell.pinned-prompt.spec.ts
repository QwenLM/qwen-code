import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const TURNS = 12;
// Output rows in one turn. More than the virtualizer's default overscan (15)
// once the turn's steps row is expanded.
const OUTPUTS = 60;
const PER_TURN = OUTPUTS + 1;

function recordEvent(record: number, suffix: string) {
  const turn = Math.floor(record / PER_TURN);
  const output = record % PER_TURN;
  const kind =
    output === 0
      ? 'user_message_chunk'
      : output % 2
        ? 'agent_thought_chunk'
        : 'agent_message_chunk';
  const text =
    output === 0
      ? `QUESTION ${turn} ${suffix}`
      : `ANSWER ${turn}.${output} ` +
        'lorem ipsum dolor sit amet '.repeat(output === OUTPUTS ? 200 : 20);
  return {
    v: 1 as const,
    id: record + 10,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: kind,
        content: { type: 'text', text },
        _meta: {
          'qwen.session.recordId': `record-${record}`,
          qwenTranscript: { sourceRecordIds: [`record-${record}`] },
        },
      },
    },
  };
}

async function openSession(
  page: Page,
  baseURL: string | undefined,
  suffix = '',
) {
  const live = Array.from({ length: TURNS * PER_TURN }, (_, index) =>
    recordEvent(index, suffix),
  );
  const sessionId = 'pinned-prompt';
  const scenario = createWebShellDaemonScenario({ sessionId, events: live });
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.route(`${baseURL}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (!url.pathname.endsWith('/turn-index')) return route.fallback();
    const limit = Number(url.searchParams.get('limit'));
    const start = Number(
      url.searchParams.get('start') ?? Math.max(0, TURNS - limit),
    );
    await route.fulfill({
      json: {
        v: 1,
        sessionId,
        snapshot: 'mock-snapshot',
        totalTurns: TURNS,
        start,
        turns: Array.from(
          { length: Math.min(limit, TURNS - start) },
          (_, index) => ({
            ordinal: start + index,
            turnId: `record-${PER_TURN * (start + index)}`,
            kind: 'prompt',
            label: `Prompt of turn ${start + index}${suffix}`,
          }),
        ),
      },
    });
  });
  await page.goto(`/session/${sessionId}`);
  await daemon.sse.waitForConnection(sessionId, { timeout: 30_000 });
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId, replayedCount: live.length }),
  );
  await expect(
    page.locator('[data-web-shell-message-row]').first(),
  ).toBeVisible();
}

const list = (page: Page) => page.locator('[data-web-shell-message-list]');
const pinned = (page: Page) => page.locator('[data-pinned-turn-prompt]');
const rowWith = (page: Page, text: string) =>
  list(page).locator('[data-web-shell-message-row]', { hasText: text });

// One turn renders as three rows: the question row, the collapsed steps
// row (thoughts and the turn's intermediate answers stay unmounted inside
// it), and the turn's final answer row (the only long answer, ~1300px).
// Park that final answer row `below` pixels under the top edge of the
// viewport: the reading line (one third down) then sits inside the answer
// row while the turn's question row stays mounted just above the viewport
// (the label source, out of the prompt-in-view zone).
//
// Rows are virtualized, so walk up from the live tail until the row is
// mounted, then correct the position and re-correct until it settles: the
// virtualizer re-measures heights as rows remount around the correction,
// which shifts the resting position.
async function scrollToRow(page: Page, text: string, below = 0) {
  await expect
    .poll(
      () =>
        list(page).evaluate(
          (element, { text, below }) => {
            const row = [
              ...element.querySelectorAll('[data-web-shell-message-row]'),
            ].find((candidate) => candidate.textContent?.includes(text));
            if (!row) {
              element.scrollTop -= 1000;
              return false;
            }
            const top =
              row.getBoundingClientRect().top -
              element.getBoundingClientRect().top;
            if (Math.abs(top - below) > 8) {
              element.scrollTop += top - below;
              return false;
            }
            return true;
          },
          { text, below },
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
}

test('pins the prompt of the turn being read when the rail is hidden @smoke', async ({
  page,
  baseURL,
}) => {
  // 900px is narrow enough for the rail to hide; at 1100px its gutters are
  // still 56px+ and the rail stays visible.
  await page.setViewportSize({ width: 900, height: 900 });
  await openSession(page, baseURL);
  await expect(page.locator('[data-global-turn-navigation]')).toBeHidden();

  // Park the turn's final answer 20px under the top edge: the question row
  // above it stays mounted just out of the viewport (the label source)
  // while the reading line sits in the answer row.
  await scrollToRow(page, 'ANSWER 5.60 ', 20);
  await expect(pinned(page)).toHaveText('QUESTION 5');
  await expect(pinned(page)).toHaveAttribute('data-pinned-turn-prompt', '5');

  // The overlay is as wide as the transcript column it labels.
  const wrapBox = (await pinned(page).locator('..').boundingBox())!;
  const rowBox = (await list(page)
    .locator('[data-web-shell-message-row]')
    .first()
    .boundingBox())!;
  expect(Math.abs(wrapBox.width - rowBox.width)).toBeLessThanOrEqual(2);
  expect(
    Math.abs(wrapBox.x + wrapBox.width - (rowBox.x + rowBox.width)),
  ).toBeLessThanOrEqual(2);

  // The overlay sits at the viewport edge and stays there during a scroll
  // (small enough that the question row stays out of the viewport).
  const box = (await pinned(page).boundingBox())!;
  const listBox = (await list(page).boundingBox())!;
  expect(box.y - listBox.y).toBeGreaterThanOrEqual(0);
  expect(box.y - listBox.y).toBeLessThan(20);
  await list(page).evaluate((element) => {
    element.scrollTop += 20;
  });
  expect((await pinned(page).boundingBox())!.y).toBe(box.y);

  // The next turn switches the label the same way...
  await scrollToRow(page, 'ANSWER 6.60 ', 20);
  await expect(pinned(page)).toHaveText('QUESTION 6');
  // ...and its prompt row in view hides the overlay.
  await scrollToRow(page, 'QUESTION 6 ', 0);
  await expect(pinned(page)).toHaveCount(0);
});

test('keeps the label after the prompt row leaves the virtualizer window', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openSession(page, baseURL);
  await scrollToRow(page, 'QUESTION 5 ', 0);
  // Expand the turn's steps row: the intermediate answers mount below it.
  await rowWith(page, 'QUESTION 5 ')
    .locator('xpath=following-sibling::*')
    .first()
    .getByRole('button')
    .first()
    .click();
  await expect(rowWith(page, 'ANSWER 5.2 ').first()).toBeVisible();
  // Walk down until the reading line is far enough into the expanded turn
  // that the question row unmounts. While it is still in view the overlay
  // is (correctly) hidden, so poll for the fallback label itself.
  await expect
    .poll(async () => {
      await list(page).evaluate((element) => {
        element.scrollTop += 800;
      });
      return pinned(page).textContent();
    })
    .toBe('Prompt of turn 5');
  // Every user row above the reading line is unmounted here, so the label
  // is the turn index label, not a user row's text.
  await expect(rowWith(page, 'QUESTION 5 ')).toHaveCount(0);
});

test('stays out of row sizing, scroll position and hit testing', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openSession(page, baseURL);
  await scrollToRow(page, 'ANSWER 5.60 ', 20);
  await expect(pinned(page)).toBeVisible();
  await expect(list(page).locator('[data-pinned-turn-prompt]')).toHaveCount(0);

  const measure = () =>
    list(page).evaluate((element) => ({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
    }));
  // Hiding the overlay is the control: nothing in the list may move.
  let shown = await measure();
  await expect
    .poll(async () => {
      shown = await measure();
      return shown;
    })
    .toEqual(shown);
  await pinned(page).evaluate((element) => {
    element.style.display = 'none';
  });
  expect(await measure()).toEqual(shown);
  await pinned(page).evaluate((element) => {
    element.style.display = '';
  });

  // A wheel over the overlay still scrolls the transcript.
  const box = (await pinned(page).boundingBox())!;
  await page.mouse.move(box.x + 5, box.y + 5);
  await page.mouse.wheel(0, 100);
  await expect
    .poll(() => list(page).evaluate((element) => element.scrollTop))
    .toBeGreaterThan(shown.scrollTop);
});

test('agrees with the rail highlight when the rail is visible', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await openSession(page, baseURL);
  await expect(page.locator('[data-global-turn-navigation]')).toBeVisible();
  await scrollToRow(page, 'ANSWER 5.60 ', 20);
  await expect(pinned(page)).toHaveAttribute('data-pinned-turn-prompt', '5');
  await expect(
    page.locator('[data-global-turn-navigation] [aria-current]'),
  ).toHaveAttribute('data-turn-ordinal', '5');
});

test('takes one line on a small viewport', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 900, height: 480 });
  await openSession(page, baseURL, 'a long question '.repeat(24));
  await scrollToRow(page, 'ANSWER 5.60 ', 20);
  await expect(pinned(page)).toBeVisible();
  await expect(pinned(page)).toContainText('a long question');
  expect((await pinned(page).boundingBox())!.height).toBeLessThanOrEqual(30);
});
