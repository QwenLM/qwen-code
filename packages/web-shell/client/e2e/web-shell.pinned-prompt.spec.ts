import { expect, test, type Page } from '@playwright/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';
import { installTurnIndexRoute } from './utils/turnIndexRoute';

const TURNS = 12;
// Output rows in one turn. More than the virtualizer's overscan once expanded.
const OUTPUTS = 60;
const PER_TURN = OUTPUTS + 1;
// Long enough to wrap to two lines at 540px, so the small-viewport clamp has
// something to clamp.
const label = (turn: number) =>
  `Prompt of turn ${turn}: ` +
  'please explain how the transcript viewport decides what to keep '.repeat(3);

function recordEvent(record: number) {
  const turn = Math.floor(record / PER_TURN);
  const output = record % PER_TURN;
  // The daemon emits a user-role echo before shell output. It must not
  // hide the label while reading the last answer of turn 6.
  if (turn === 6 && output === OUTPUTS - 1) {
    return {
      v: 1 as const,
      id: record + 10,
      type: 'user_shell_command' as const,
      data: { command: 'pwd', cwd: '/workspace' },
    };
  }
  const kind =
    output === 0
      ? 'user_message_chunk'
      : output % 2
        ? 'agent_thought_chunk'
        : 'agent_message_chunk';
  const text =
    output === 0
      ? `QUESTION ${turn} `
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

async function openSession(page: Page, baseURL: string | undefined) {
  const live = Array.from({ length: TURNS * PER_TURN }, (_, index) =>
    recordEvent(index),
  );
  const sessionId = 'pinned-prompt';
  const scenario = createWebShellDaemonScenario({ sessionId, events: live });
  scenario.capabilities.features.push(
    'session_turn_navigation',
    'session_transcript_pagination',
  );
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await installTurnIndexRoute(page, baseURL, {
    sessionId,
    totalTurns: TURNS,
    turnId: (turn) => `record-${PER_TURN * turn}`,
    label,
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

// The rail shows wherever the transcript has gutters for it, so the hidden-rail
// cases switch the chat to the full width.
async function hideRail(page: Page) {
  await page.getByRole('button', { name: /Ultra wide|超宽/ }).click();
  await expect(page.locator('[data-global-turn-navigation]')).toBeHidden();
}

const list = (page: Page) => page.locator('[data-web-shell-message-list]');
const pinned = (page: Page) => page.locator('[data-pinned-turn-prompt]');
const rowWith = (page: Page, text: string) =>
  list(page).locator('[data-web-shell-message-row]', { hasText: text });

// Rows are virtualized, so walk up from the live tail until the row is mounted,
// then place its top relative to the viewport top. Negative offsets scroll
// into a long answer so its prompt is off screen. Repeat until the row
// stays at that offset.
async function scrollToRow(page: Page, text: string, offset = 0) {
  // A user scroll first, so the list stops following the live tail.
  await list(page).hover();
  await page.mouse.wheel(0, -1500);
  await expect
    .poll(() =>
      list(page).evaluate(
        (element, { text, offset }) => {
          const row = [
            ...element.querySelectorAll('[data-web-shell-message-row]'),
          ].find((candidate) => candidate.textContent?.includes(text));
          if (!row) {
            element.scrollTop -= 1000;
            return false;
          }
          const delta =
            row.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            offset;
          if (Math.abs(delta) <= 1) return true;
          element.scrollTop += delta;
          return false;
        },
        { text, offset },
      ),
    )
    .toBe(true);
}

test('pins the prompt of the turn being read when the rail is hidden @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openSession(page, baseURL);
  await hideRail(page);

  await scrollToRow(page, `ANSWER 5.${OUTPUTS}`, -200);
  await expect(pinned(page)).toHaveText(label(5));
  await expect(pinned(page)).toHaveAttribute('data-pinned-turn-prompt', '5');

  // The overlay sits at the viewport edge and stays there during a scroll.
  const box = (await pinned(page).boundingBox())!;
  const listBox = (await list(page).boundingBox())!;
  expect(box.y - listBox.y).toBeGreaterThanOrEqual(0);
  expect(box.y - listBox.y).toBeLessThan(20);
  await list(page).evaluate((element) => {
    element.scrollTop += 60;
  });
  expect((await pinned(page).boundingBox())!.y).toBe(box.y);

  // The next turn switches the label, and its prompt row in view hides it.
  await scrollToRow(page, `ANSWER 6.${OUTPUTS}`, -200);
  await expect(pinned(page)).toHaveText(label(6));
  await scrollToRow(page, 'QUESTION 6', 20);
  await expect(pinned(page)).toHaveCount(0);
});

test('keeps the label after the prompt row leaves the virtualizer window', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openSession(page, baseURL);
  await hideRail(page);
  await scrollToRow(page, 'QUESTION 5');
  await rowWith(page, 'QUESTION 5')
    .locator('xpath=following-sibling::*')
    .first()
    .getByRole('button')
    .first()
    .click();
  await expect(rowWith(page, 'ANSWER 5.2 ').first()).toBeVisible();
  await expect
    .poll(async () => {
      await list(page).evaluate((element) => {
        element.scrollTop += 800;
      });
      return rowWith(page, 'QUESTION 5').count();
    })
    .toBe(0);
  await expect(rowWith(page, 'ANSWER 5.')).not.toHaveCount(0);
  await expect(pinned(page)).toHaveText(label(5));
});

test('stays out of row sizing, scroll position and hit testing', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1100, height: 900 });
  await openSession(page, baseURL);
  await hideRail(page);
  await scrollToRow(page, `ANSWER 5.${OUTPUTS}`, -200);
  await expect(pinned(page)).toBeVisible();
  await expect(list(page).locator('[data-pinned-turn-prompt]')).toHaveCount(0);

  const measure = () =>
    list(page).evaluate((element) => ({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
    }));
  // Wait until two samples in a row agree, then use that as the control.
  let previous = await measure();
  await expect
    .poll(async () => {
      const next = await measure();
      const stable =
        next.scrollTop === previous.scrollTop &&
        next.scrollHeight === previous.scrollHeight;
      previous = next;
      return stable;
    })
    .toBe(true);
  const shown = previous;
  // Hiding the overlay is the control: nothing in the list may move.
  const overlay = pinned(page).locator('..');
  await overlay.evaluate((element) => {
    element.style.display = 'none';
  });
  expect(await measure()).toEqual(shown);
  await overlay.evaluate((element) => {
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
  await scrollToRow(page, `ANSWER 5.${OUTPUTS}`, -200);
  await expect(pinned(page)).toHaveAttribute('data-pinned-turn-prompt', '5');
  await expect(
    page.locator('[data-global-turn-navigation] [aria-current]'),
  ).toHaveAttribute('data-turn-ordinal', '5');
});

test('takes one line on a small viewport', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 540, height: 480 });
  await openSession(page, baseURL);
  await scrollToRow(page, `ANSWER 5.${OUTPUTS}`, -200);
  await expect(pinned(page)).toBeVisible();
  expect((await pinned(page).boundingBox())!.height).toBeLessThanOrEqual(30);

  // The same label takes two lines on a taller viewport.
  await page.setViewportSize({ width: 540, height: 900 });
  await expect
    .poll(async () => (await pinned(page).boundingBox())?.height ?? 0)
    .toBeGreaterThan(30);
  // Two 18px lines plus vertical padding and borders.
  expect((await pinned(page).boundingBox())!.height).toBeLessThanOrEqual(46);
});
