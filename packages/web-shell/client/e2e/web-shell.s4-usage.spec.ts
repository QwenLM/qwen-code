import { expect, test } from './utils/test';

const FIXTURE = '/e2e/fixtures/s4-usage-managed.html';

async function openBoard(
  page: import('@playwright/test').Page,
  id: string,
): Promise<void> {
  await page.evaluate((boardId) => {
    const board = document.querySelector<HTMLDetailsElement>(
      `[data-testid="token-usage-${boardId}"]`,
    );
    if (board && !board.open) {
      board.open = true;
      board.dispatchEvent(new Event('toggle'));
    }
  }, id);
}

function parseDurationMs(text: string): number {
  const match = text.trim().match(/^([\d.]+)(ms|s)$/);
  if (!match) throw new Error(`unparseable duration: ${text}`);
  return Number(match[1]) * (match[2] === 's' ? 1000 : 1);
}

test('Managed usage tab reuses the daemon panel with real per-model data @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=rich`);
  const hero = page.locator('[data-testid="token-usage-hero"]');
  await expect(hero).toBeVisible();
  await expect(hero).toContainText('API time');
  await expect(hero).not.toContainText('Total time');
  // Partial cache coverage (qwen-max did not report cache counts): Hero stays
  // Unavailable instead of printing a subset rate as a whole-session rate.
  await expect(hero).toContainText('Unavailable');
  await openBoard(page, 'time');
  await expect(
    page.locator('[data-testid="token-usage-tool-time-unavailable"]'),
  ).toBeVisible();
  await expect(page.locator('[data-testid="token-usage-tools"]')).toHaveCount(
    0,
  );

  const tokens = page.locator('[data-testid="token-usage-tokens"]');
  await expect(tokens).toContainText('qwen3-coder-plus');
  await expect(tokens).toContainText('qwen-max');
  await expect(tokens).toContainText('Other models');
  await expect(tokens).toContainText('Cache: 97K (52.4% of 185K)');
  await expect(tokens).toContainText('Input (cache unavailable): 40K');
  await expect(tokens).not.toContainText('cache 0.0%');
  await expect(tokens).not.toContainText('a'.repeat(64));

  await openBoard(page, 'performance');
  await expect(
    page.locator('[data-testid="token-usage-performance"]'),
  ).toContainText('Failed: http ×1');
  // A request's TTFT plus its generation window cannot exceed its latency;
  // pin the relation across every model card so impossible fixture numbers
  // cannot ship as evidence.
  const cards = await page.evaluate(() => {
    const out: Array<{ name: string; values: Record<string, string> }> = [];
    const lists = document.querySelectorAll(
      '[data-testid="token-usage-performance"] dl',
    );
    for (const dl of lists) {
      const card = dl.closest('div[data-color]');
      if (!card) continue;
      const values: Record<string, string> = {};
      for (const row of dl.querySelectorAll(':scope > div')) {
        values[row.querySelector('dt')!.textContent ?? ''] =
          row.querySelector('dd')!.textContent ?? '';
      }
      out.push({ name: card.textContent ?? '', values });
    }
    return out;
  });
  expect(cards).toHaveLength(3);
  for (const card of cards) {
    expect(
      parseDurationMs(card.values['First token']!) +
        parseDurationMs(card.values['Generation']!),
    ).toBeLessThanOrEqual(parseDurationMs(card.values['Avg latency']!));
  }
  await openBoard(page, 'speed');
  const speed = page.locator('[data-testid="token-usage-speed"]');
  await expect(
    speed.locator('[data-testid="token-usage-trend"]'),
  ).toBeVisible();
  // Five timed main-source samples are plotted; the summary reports that count
  // instead of the wider 8-request TTFT total.
  await expect(speed.locator('summary')).toContainText('5 timed requests');
  // The recent-window 429 failure projects into the trend's failure strip and
  // surfaces in the scrubber tooltip for the latest bin.
  await expect(
    speed.locator('svg[aria-label*="TTFT"][height="88"] path[d*="74l7,7"]'),
  ).toHaveCount(1);
  const scrubber = speed.getByRole('slider');
  await scrubber.focus();
  await scrubber.press('End');
  await expect(speed.getByRole('tooltip')).toContainText('Failed · 429');
});

test('aggregate fallback and unknown cache render unavailable, never zero @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=sparse`);
  const hero = page.locator('[data-testid="token-usage-hero"]');
  await expect(hero).toBeVisible();
  await expect(hero).toContainText('Unavailable');
  const tokens = page.locator('[data-testid="token-usage-tokens"]');
  await expect(tokens).toContainText('All models');
  await expect(tokens).toContainText('Cache: Unavailable');
  await expect(page.locator('[data-testid="token-usage-speed"]')).toHaveCount(
    0,
  );
  await openBoard(page, 'time');
  await expect(
    page.locator('[data-testid="token-usage-tool-time-unavailable"]'),
  ).toBeVisible();
});

test('a bucket that only partly reported cache claims no rate @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=partial`);
  const hero = page.locator('[data-testid="token-usage-hero"]');
  await expect(hero).toBeVisible();
  await expect(hero).toContainText('Unavailable');
  await expect(hero).not.toContainText('20.0%');
  const tokens = page.locator('[data-testid="token-usage-tokens"]');
  await expect(tokens).toContainText('Cache: Unavailable');
  // The backend never said the other 160K was uncached.
  await expect(tokens).not.toContainText('Uncached input');
  await expect(tokens).not.toContainText('160K');
});

test('a foreign-session envelope renders unavailable @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=foreign`);
  await expect(page.locator('[data-testid="token-usage-panel"]')).toHaveText(
    'Usage is unavailable for this session.',
  );
});

test('unsupported statistics render the unavailable state @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=unavailable`);
  await expect(page.locator('[data-testid="token-usage-panel"]')).toHaveText(
    'Usage is unavailable for this session.',
  );
});

test('a failed read surfaces a retryable error and recovers @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=error`);
  const alert = page.locator('[role="alert"]');
  await expect(alert).toContainText('Statistics query failed (500)');
  await alert.getByRole('button').click();
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
});

test('the shared right panel offers usage without tool results and opens it @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=panel`);
  const actions = page.locator('[data-testid="right-panel-empty-actions"]');
  await expect(actions).toBeVisible();
  // S5 registers context beside usage on diagnostics-only sessions.
  await expect(actions.getByRole('button')).toHaveCount(2);
  await expect(actions).toContainText('Usage & Time');
  await expect(actions).toContainText('Context Usage');
  await expect(actions).not.toContainText('Outputs');
  await actions.getByRole('button', { name: 'Usage & Time' }).click();
  await expect(page.locator('[role="tab"]')).toHaveCount(1);
  await expect(page.locator('[role="tab"]')).toContainText('Usage & Time');
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
  await openBoard(page, 'time');
  await expect(
    page.locator('[data-testid="token-usage-tool-time-unavailable"]'),
  ).toBeVisible();
});

test('the add menu lists both contributions when both capabilities exist @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=panel-both`);
  await expect(page.locator('[role="tab"]')).toHaveCount(1);
  await page.getByRole('button', { name: 'Add panel' }).click();
  const items = page.locator('[role="menuitem"]');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('Outputs');
  await expect(items.nth(1)).toContainText('Usage & Time');
  await expect(items.nth(2)).toContainText('Context Usage');
  await items.nth(1).click();
  await expect(page.locator('[role="tab"]')).toHaveCount(2);
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
});

test('reads carry the tenant client id and poll at the Managed cadence @smoke', async ({
  page,
}) => {
  await page.goto(`${FIXTURE}?view=rich`);
  await expect(page.locator('[data-testid="token-usage-hero"]')).toBeVisible();
  await page.waitForTimeout(6_000);
  const calls = await page.evaluate(
    () =>
      (
        window as unknown as {
          __s4Calls: Array<{
            clientId: string;
            sessionId: string;
            at: number;
          }>;
        }
      ).__s4Calls,
  );
  // At least one poll beyond the initial read, spaced at the Managed 5 s
  // cadence; the daemon's 2 s cadence would show gaps under 3 s.
  expect(calls.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < calls.length; i += 1) {
    expect(calls[i]!.at - calls[i - 1]!.at).toBeGreaterThanOrEqual(4_000);
  }
  for (const call of calls) {
    expect(call.clientId).toBe('client-a');
    expect(call.sessionId).toBe('s-managed');
  }
});
