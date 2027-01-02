import { expect, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

export const WIDE_HEADERS = [
  'Service',
  'Region',
  'Score',
  'Owner',
  'Status',
  'Latency',
  'Notes',
  'Environment',
];

export const WIDE_TABLE_MARKDOWN = [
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

export const MANAGED_TABLE_EVENTS = (sessionId: string) => [
  {
    sequence: 1,
    createdAt: 1000,
    type: 'turn.accepted',
    sessionId,
    turnId: 'turn-1',
    data: {
      input: [{ type: 'input_text', text: 'Summarize services' }],
    },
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

/**
 * `baseURL` must be the same value handed to `installMockDaemon`, which
 * registers its routes by `new URL(baseURL).origin`.
 */
export async function openDaemonTable(
  page: Page,
  baseURL: string,
  options: {
    theme?: 'dark' | 'light';
    width?: number;
    height?: number;
    trusted?: boolean;
    reportPublication?: boolean;
  } = {},
) {
  const { theme = 'dark', width, height } = options;
  if (width && height) await page.setViewportSize({ width, height });
  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Show the quarterly service matrix.', { id: 1 }),
      assistantTextEvent(WIDE_TABLE_MARKDOWN, { id: 2 }),
      turnCompleteEvent('prompt-table-controls', { id: 3 }),
    ],
  });
  if (options.trusted)
    scenario.capabilities.workspaces = [
      { id: 'test', cwd: scenario.workspaceCwd, primary: true, trusted: true },
    ];
  if (options.reportPublication)
    scenario.capabilities.features = [
      ...scenario.capabilities.features,
      'report_publication',
    ];
  const daemon = await installMockDaemon(page, scenario, { baseURL });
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

/**
 * Pay Vite's cold transform of the module graph in a `beforeAll` hook instead
 * of inside the first test. When this spec is the only one running against a
 * fresh dev server, that transform otherwise consumes the whole per-test
 * budget before any assertion runs; the hook has its own allowance, so no
 * assertion or handshake timeout has to be loosened.
 */
export async function warmDevServer(
  browser: import('@playwright/test').Browser,
  baseURL: string,
) {
  const context = await browser.newContext({ baseURL });
  try {
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(
      () => (document.querySelector('#root')?.childElementCount ?? 0) > 0,
      undefined,
      { timeout: 120_000 },
    );
  } finally {
    await context.close();
  }
}

export async function applyTextFilter(
  page: Page,
  filterLabel: string,
  inputName: string,
  value: string,
) {
  await page.getByRole('button', { name: filterLabel, exact: true }).click();
  await page.locator(`input[name="${inputName}"]`).fill(value);
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
}
