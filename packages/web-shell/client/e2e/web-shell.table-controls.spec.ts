import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const WIDE_HEADERS = [
  'Service',
  'Region',
  'Score',
  'Owner',
  'Status',
  'Latency',
  'Notes',
  'Environment',
];

const WIDE_TABLE_MARKDOWN = [
  '## Quarterly Service Matrix',
  '',
  `| ${WIDE_HEADERS.join(' | ')} |`,
  `| ${WIDE_HEADERS.map(() => '---').join(' | ')} |`,
  '| Gateway | Tokyo | 92 | Alice Chen | Healthy | 14ms | Edge routing and TLS termination cluster | production-ap-northeast-1 |',
  '| Worker | Berlin | 78 | Bob Muller | Degraded | 48ms | Async job runner for search indexing | production-eu-central-1 |',
  '| Billing | Tokyo | 85 | Carol Lin | Healthy | 21ms | Ledger reconciliation and invoice export | production-ap-northeast-1 |',
  '| Search | Oregon | 64 | David Park | Healthy | 33ms | Full-text query planner and shard cache | production-us-west-2 |',
  '| Auth | Berlin | 97 | Eve Novak | Healthy | 9ms | OAuth token issuer and session verifier | production-eu-central-1 |',
].join('\n');

async function openDaemonTable(
  page: Page,
  testInfo: TestInfo,
  options: { width?: number; height?: number; theme?: 'dark' | 'light' } = {},
) {
  const { width = 1280, height = 800, theme = 'dark' } = options;
  await page.setViewportSize({ width, height });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show the quarterly service matrix.', { id: 1 }),
      assistantTextEvent(WIDE_TABLE_MARKDOWN, { id: 2 }),
      turnCompleteEvent('prompt-table-controls', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(
    `/session/${encodeURIComponent(scenario.sessionId)}?theme=${theme}&lang=en`,
  );
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: scenario.events.length,
    }),
  );
  await expect(page.getByRole('table')).toBeVisible();
  return { scenario, daemon };
}

test.describe('Web Shell enhanced table controls (Slice A)', () => {
  for (const theme of ['dark', 'light'] as const) {
    test(`desktop ${theme} theme supports scroll edges, header click sort, freeze controls, clear-all filters, and quick search`, async ({
      page,
    }, testInfo) => {
      await openDaemonTable(page, testInfo, {
        width: 1280,
        height: 800,
        theme,
      });

      const table = page.getByRole('table');
      const scroller = table.locator('..');
      const startEdge = page.locator('[data-scroll-edge="start"]');
      const endEdge = page.locator('[data-scroll-edge="end"]');

      // 1. Horizontal scroll affordance: initially only trailing edge shadow is visible.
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

      // 2. Freeze first column via toolbar button suppresses start scroll shadow to prevent collision.
      const freezeButton = page.locator('[data-table-freeze-toggle]');
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'false');
      await freezeButton.click();
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'true');
      await expect(startEdge).toHaveCount(0);
      await expect(endEdge).toBeVisible();

      // Custom Columns popover exposes synchronized freeze checkbox.
      await page.getByRole('button', { name: 'Custom columns' }).click();
      const freezeCheckbox = page.locator('[data-table-freeze-checkbox]');
      await expect(freezeCheckbox).toBeVisible();
      await expect(freezeCheckbox).toHaveAttribute('data-state', 'checked');
      await freezeCheckbox.click();
      await expect(freezeCheckbox).toHaveAttribute('data-state', 'unchecked');
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'false');
      await page.keyboard.press('Escape');
      await expect(startEdge).toBeVisible();

      // Reset scroll to left so header controls are in view.
      await scroller.evaluate((el) => {
        el.scrollLeft = 0;
      });
      await expect(startEdge).toHaveCount(0);

      // 3. Click column header text ("Score") to cycle sort asc -> desc -> none.
      const scoreHeaderLabel = page.locator('[data-header-sort-label]', {
        hasText: 'Score',
      });
      await scoreHeaderLabel.click();
      const firstRowService = () =>
        page.locator('tbody tr').first().locator('td').nth(1);
      await expect(firstRowService()).toHaveText('Search'); // score 64
      await scoreHeaderLabel.click();
      await expect(firstRowService()).toHaveText('Auth'); // score 97
      await scoreHeaderLabel.click();
      await expect(firstRowService()).toHaveText('Gateway'); // original order

      // 4. Apply two column filters and clear all with one click.
      await page.getByRole('button', { name: 'Filter Region' }).click();
      await page
        .locator('input[name="markdown-table-text-filter-1"]')
        .fill('Tokyo');
      await page.getByRole('button', { name: 'Confirm' }).click();

      await page.getByRole('button', { name: 'Filter Service' }).click();
      await page
        .locator('input[name="markdown-table-text-filter-0"]')
        .fill('Gateway');
      await page.getByRole('button', { name: 'Confirm' }).click();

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
    });
  }

  test('mobile narrow viewport collapses search to icon button and preserves single-row toolbar', async ({
    browser,
  }, testInfo) => {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    try {
      await openDaemonTable(page, testInfo, {
        width: 390,
        height: 844,
        theme: 'dark',
      });

      const toolbar = page.locator(
        '[data-selection-copy-table] > [data-selection-copy-ignore]',
      );
      const toolbarBox = (await toolbar.boundingBox())!;
      expect(toolbarBox.height).toBeLessThanOrEqual(40);

      // Search starts collapsed as a single icon trigger on narrow viewports.
      const searchToggle = page.locator('[data-table-search-toggle]');
      const searchInput = page.locator('[data-table-search-input]');
      await expect(searchToggle).toBeVisible();
      await expect(searchInput).toBeHidden();

      // Tapping search toggle expands the inline input without breaking toolbar height.
      await searchToggle.click();
      await expect(searchInput).toBeVisible();
      const expandedToolbarBox = (await toolbar.boundingBox())!;
      expect(expandedToolbarBox.height).toBeLessThanOrEqual(40);

      await searchInput.fill('Berlin');
      await expect(page.locator('tbody tr')).toHaveCount(2);

      // Freeze toggle is directly reachable on mobile.
      const freezeButton = page.locator('[data-table-freeze-toggle]');
      await expect(freezeButton).toBeVisible();
      await freezeButton.click();
      await expect(freezeButton).toHaveAttribute('aria-pressed', 'true');

      // Coarse-pointer header controls have non-overlapping touch hit boxes >= 30px tall.
      const filterBox = (await page
        .getByRole('button', { name: 'Filter Service', exact: true })
        .boundingBox())!;
      const sortBox = (await page
        .getByRole('button', { name: 'Sort by Service', exact: true })
        .boundingBox())!;
      expect(filterBox.height).toBeGreaterThanOrEqual(30);
      expect(sortBox.height).toBeGreaterThanOrEqual(30);
      expect(sortBox.x).toBeGreaterThanOrEqual(
        filterBox.x + filterBox.width - 0.5,
      );
    } finally {
      await context.close();
    }
  });

  test('ManagedAgentWebShell renders enhanced Markdown tables by default', async ({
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
    const events = [
      {
        sequence: 1,
        createdAt: 1000,
        type: 'turn.accepted',
        sessionId,
        turnId: 'turn-1',
        data: { input: [{ type: 'input_text', text: 'Summarize services' }] },
      },
      {
        sequence: 2,
        createdAt: 2000,
        type: 'item.output_text.delta',
        sessionId,
        turnId: 'turn-1',
        itemId: 'item-1',
        data: { text: WIDE_TABLE_MARKDOWN },
      },
      {
        sequence: 3,
        createdAt: 3000,
        type: 'turn.completed',
        sessionId,
        turnId: 'turn-1',
        data: {},
      },
    ];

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

    // Enhanced table controls appear inside ManagedAgentWebShell by default.
    await expect(page.getByRole('table')).toBeVisible();
    await expect(page.locator('[data-table-search-input]')).toBeVisible();
    await expect(page.locator('[data-table-freeze-toggle]')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Sort by Service', exact: true }),
    ).toBeVisible();

    // Quick search works interactively inside ManagedAgentWebShell.
    await page.locator('[data-table-search-input]').fill('Tokyo');
    await expect(page.locator('tbody tr')).toHaveCount(2);
  });
});
