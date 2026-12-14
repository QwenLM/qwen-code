import { expect, test } from './utils/test';
import {
  applyTextFilter,
  MANAGED_TABLE_EVENTS,
  openDaemonTable,
  warmDevServer,
} from './web-shell.table-controls.fixtures';

test.describe('Web Shell enhanced table controls (Slice A)', () => {
  test.beforeAll(async ({ browser }, testInfo) => {
    // Cold Vite transform belongs to the hook budget, not a test's.
    testInfo.setTimeout(180_000);
    await warmDevServer(browser, String(testInfo.project.use.baseURL));
  });

  for (const theme of ['dark', 'light'] as const) {
    test(`@smoke desktop ${theme} theme supports scroll edges, header click sort, freeze controls, clear-all filters, and quick search`, async ({
      page,
    }, testInfo) => {
      const baseURL = String(testInfo.project.use.baseURL);
      await openDaemonTable(page, baseURL, {
        width: 1280,
        height: 800,
        theme,
      });

      const table = page.getByRole('table');
      const scroller = table.locator('..');
      const startEdge = page.locator('[data-scroll-edge="start"]');
      const endEdge = page.locator('[data-scroll-edge="end"]');

      // 1. Horizontal scroll affordance: at rest only the trailing edge shows.
      await expect(endEdge).toBeVisible();
      await expect(startEdge).toHaveCount(0);

      await expect
        .poll(async () =>
          scroller.evaluate((el) => {
            el.scrollLeft = 180;
            return el.scrollLeft;
          }),
        )
        .toBeGreaterThan(0);
      await expect(startEdge).toBeVisible();
      await expect(endEdge).toBeVisible();

      // Fully scrolled right: only the leading shadow remains.
      await expect
        .poll(async () =>
          scroller.evaluate((el) => {
            el.scrollLeft = el.scrollWidth;
            return el.scrollWidth - el.clientWidth - el.scrollLeft;
          }),
        )
        .toBeLessThanOrEqual(1);
      await expect(startEdge).toBeVisible();
      await expect(endEdge).toHaveCount(0);

      await scroller.evaluate((el) => {
        el.scrollLeft = 180;
      });
      await expect(endEdge).toBeVisible();

      // 2. Freezing the first column suppresses the start scroll shadow and
      // keeps the pinned header cell at the scroller's leading edge.
      const freezeButton = page.locator('[data-table-freeze-toggle]');
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'false');
      await freezeButton.click();
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'true');
      await expect(startEdge).toHaveCount(0);
      await expect(endEdge).toBeVisible();

      const pinnedStaysPut = await scroller.evaluate((el) => {
        const header = el.querySelector('thead th[aria-sort]');
        if (!header) return null;
        const before = header.getBoundingClientRect().left;
        el.scrollLeft = 320;
        const after = header.getBoundingClientRect().left;
        return { before, after, scrollLeft: el.scrollLeft };
      });
      expect(pinnedStaysPut).not.toBeNull();
      expect(pinnedStaysPut!.scrollLeft).toBeGreaterThan(180);
      expect(
        Math.abs(pinnedStaysPut!.after - pinnedStaysPut!.before),
      ).toBeLessThanOrEqual(1);
      await scroller.evaluate((el) => {
        el.scrollLeft = 180;
      });

      await page.getByRole('button', { name: 'Custom columns' }).click();
      const freezeCheckbox = page.locator('[data-table-freeze-checkbox]');
      await expect(freezeCheckbox).toBeVisible();
      await expect(freezeCheckbox).toHaveAttribute('data-state', 'checked');
      await freezeCheckbox.click();
      await expect(freezeCheckbox).toHaveAttribute('data-state', 'unchecked');
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.press('Escape');
      await expect(startEdge).toBeVisible();

      await scroller.evaluate((el) => {
        el.scrollLeft = 0;
      });
      await expect(startEdge).toHaveCount(0);

      // 3. Clicking the header label cycles asc -> desc -> none.
      const scoreHeaderLabel = page.locator('[data-header-sort-label]', {
        hasText: 'Score',
      });
      const firstRowService = () =>
        page.locator('tbody tr').first().locator('td').nth(1);
      await scoreHeaderLabel.click();
      await expect(firstRowService()).toHaveText('Search');
      await scoreHeaderLabel.click();
      await expect(firstRowService()).toHaveText('Auth');
      await scoreHeaderLabel.click();
      await expect(firstRowService()).toHaveText('Gateway');

      // 4. Two column filters, then one click clears both.
      await applyTextFilter(
        page,
        'Filter Region',
        'markdown-table-text-filter-1',
        'Tokyo',
      );
      await applyTextFilter(
        page,
        'Filter Service',
        'markdown-table-text-filter-0',
        'Gateway',
      );
      await expect(page.locator('tbody tr')).toHaveCount(1);
      const clearFiltersButton = page.locator('[data-table-clear-filters]');
      await expect(clearFiltersButton).toBeVisible();
      await expect(clearFiltersButton).toContainText('2 filters');
      await clearFiltersButton.click();
      await expect(clearFiltersButton).toHaveCount(0);
      await expect(page.locator('tbody tr')).toHaveCount(5);

      // 5. Quick cross-column search filters rows and clears cleanly.
      const searchInput = page.locator('[data-table-search-input]');
      await expect(searchInput).toBeVisible();
      await searchInput.fill('reconciliation');
      await expect(page.locator('tbody tr')).toHaveCount(1);
      await expect(firstRowService()).toHaveText('Billing');
      await page.locator('[data-table-search-clear]').click();
      await expect(page.locator('tbody tr')).toHaveCount(5);

      // 6. A Markdown link header must stay a span and never sort on link click.
      await expect(page.locator('thead button a')).toHaveCount(0);
    });
  }

  test('@smoke ManagedAgentWebShell renders enhanced Markdown tables by default', async ({
    page,
  }) => {
    const sessionId = 'managed-table-parity-s1';
    const session = {
      sessionId,
      agentId: 'agent-a',
      title: 'Managed table parity',
      status: 'closed',
      createdAt: 1,
      updatedAt: 3,
      lastSequence: 3,
      capabilities: {
        tasks: false,
        actions: false,
        artifacts: false,
        diagnostics: false,
        workspaceTurns: false,
      },
    };
    const events = MANAGED_TABLE_EVENTS(sessionId);

    await page.route('**/api/agent/web-shell/v1/**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/sessions/query'))
        return route.fulfill({ json: { data: [session], hasMore: false } });
      if (path.endsWith('/sessions/get'))
        return route.fulfill({ json: session });
      if (path.endsWith('/workspaces/query'))
        return route.fulfill({ json: { data: [], hasMore: false } });
      if (path.endsWith('/runtime-nodes/query'))
        return route.fulfill({ json: { supported: false, data: [] } });
      if (path.endsWith('/user-messages/query'))
        return route.fulfill({ json: { paused: false, messages: [] } });
      if (path.endsWith('/transcript/query'))
        return route.fulfill({
          json: {
            items: [],
            events,
            lastSequence: 3,
            coveredSequence: 3,
            hasMore: false,
          },
        });
      if (path.endsWith('/events/stream'))
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      return route.fulfill({ json: {} });
    });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(
      `/e2e/fixtures/managed-usability.html?session=${sessionId}&theme=dark`,
    );

    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.locator('[data-table-search-input]')).toBeVisible();
    await expect(page.locator('[data-table-freeze-toggle]')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Sort by Service', exact: true }),
    ).toBeVisible();

    await page.locator('[data-table-search-input]').fill('Tokyo');
    await expect(page.locator('tbody tr')).toHaveCount(2);
  });
});
