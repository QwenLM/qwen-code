import { expect, test } from './utils/test';
import {
  mockManagedRightPanelRoutes,
  openManagedSession,
  RP_SESSION_1,
  RP_SESSION_2,
} from './utils/managedRightPanel';
import type { JavaAgentSession } from '../components/managed/java-managed-agent-client';

function summaryWithDiagnostics(
  sessionId: string,
  title: string,
  diagnostics: boolean,
  artifacts: boolean,
): JavaAgentSession {
  return {
    sessionId,
    title,
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    modelContext: { inputTokens: 60_000, contextWindowSize: 200_000 },
    capabilities: {
      actions: false,
      artifacts,
      tasks: false,
      workspaceTurns: false,
      inputAttachments: false,
      diagnostics,
    },
  } as JavaAgentSession;
}

const CONTEXT_USAGE = {
  schemaVersion: 1,
  readRevision: '12',
  availability: 'available',
  coverageReasons: [],
  sourceSequence: '10',
  stale: false,
  staleReasons: [],
  estimated: true,
  context: {
    version: 1,
    attemptId: 'attempt',
    turnId: 'turn',
    model: 'model-a',
    observedAt: 1_700_000_000_000,
    inputTokens: 60_000,
    cachedTokens: 12_000,
    contextWindowSize: 200_000,
    breakdown: {
      systemPrompt: 100,
      builtinTools: 20,
      mcpTools: 10,
      instructionFiles: 30,
      memoryFiles: 5,
      skills: 5,
      startupContext: 0,
      messages: 200,
    },
    thresholds: null,
    details: [
      { category: 'builtinTools', name: 'read_file', tokens: 20 },
      { category: 'memoryFiles', name: 'QWEN.md', tokens: 5 },
    ],
    attributionComplete: true,
    detailsTruncated: false,
  },
};

async function mockContextRoutes(page: import('@playwright/test').Page) {
  await mockManagedRightPanelRoutes(page);
  const summaries = [
    summaryWithDiagnostics(RP_SESSION_1, 'First conversation', true, true),
    summaryWithDiagnostics(RP_SESSION_2, 'Second conversation', true, false),
  ];
  await page.route('**/sessions/query', (route) =>
    route.fulfill({ json: { data: summaries, hasMore: false } }),
  );
  await page.route('**/sessions/get', (route) => {
    const body = route.request().postDataJSON();
    const found = summaries.find((s) => s.sessionId === body.sessionId);
    return route.fulfill({ json: found ?? summaries[0] });
  });
  await page.route('**/session-context-usage/query', (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: { ...CONTEXT_USAGE, sessionId: body.sessionId },
    });
  });
}

async function openContextPanel(page: import('@playwright/test').Page) {
  // Clicking the ring pins the usage popover; its secondary button opens the
  // shared panel.
  await page.locator('[data-web-shell-context-usage]').click();
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', { name: 'View details', exact: true })
    .click();
}

test('composer context ring opens the shared right panel context tab @smoke', async ({
  page,
}, testInfo) => {
  await mockContextRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await openContextPanel(page);
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toBeVisible();
  await expect(aside.locator('[data-web-shell-context-meter]')).toBeVisible();
  await expect(aside).toContainText('30.0%');
  await expect(aside).toContainText('read_file');
  await expect(aside).toContainText('Categories are local estimates');
  // The diagnostics dialog is not the context surface anymore.
  await expect(
    page.locator('[role="dialog"]', { hasText: 'Session diagnostics' }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('context-panel-docked-desktop.png'),
  });

  // Both contributions list in the add menu while a tab is active.
  await page.locator('button[aria-label="Add panel"]').click();
  await expect(page.getByRole('menuitem', { name: 'Outputs' })).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Context Usage' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');

  // The diagnostics menu item still opens the shared diagnostics dialog.
  await page.locator('button[data-managed-header-actions-trigger]').click();
  await page.getByRole('menuitem', { name: 'Session diagnostics' }).click();
  const dialog = page.locator('[role="dialog"]', {
    hasText: 'Session diagnostics',
  });
  await expect(dialog).toBeVisible();
  // Capture the legacy context surface (plain field list) for before/after.
  await dialog.getByRole('tab', { name: 'Context', exact: true }).click();
  await page.screenshot({
    path: testInfo.outputPath('context-dialog-before-surface.png'),
  });
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // Session switch closes the panel (no tab carries across tenants).
  await page.getByText('Second conversation').click();
  await expect(aside).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('diagnostics-only sessions get the context tab without tool results', async ({
  page,
}, testInfo) => {
  await mockContextRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_2);
  await openContextPanel(page);
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toBeVisible();
  await expect(aside).toContainText('30.0%');
  await expect(aside).not.toContainText('Outputs');
  await page.locator('button[aria-label="Add panel"]').click();
  const items = page.locator('[role="menuitem"]');
  // diagnostics-only: S4 usage + S5 context + S3 trajectory register; Outputs stays absent.
  await expect(items).toHaveCount(3);
  await expect(items.nth(0)).toContainText('Usage & Time');
  await expect(items.nth(1)).toContainText('Context Usage');
  await expect(items.nth(2)).toContainText('Trajectory');
  await expect(items.filter({ hasText: 'Outputs' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.screenshot({
    path: testInfo.outputPath('context-panel-diagnostics-only.png'),
  });
  expect(errors).toEqual([]);
});

test('without the diagnostics capability the context contribution stays hidden', async ({
  page,
}) => {
  await mockManagedRightPanelRoutes(page);
  await page.route('**/sessions/get', (route) => {
    const body = route.request().postDataJSON();
    return route.fulfill({
      json: summaryWithDiagnostics(
        body.sessionId,
        'First conversation',
        false,
        true,
      ),
    });
  });
  const errors = await openManagedSession(page, RP_SESSION_1);
  await page
    .getByTestId('chat-context-header')
    .getByRole('button', { name: 'Toggle right panel' })
    .click();
  await page.locator('button[aria-label="Add panel"]').click();
  await expect(page.getByRole('menuitem', { name: 'Outputs' })).toBeVisible();
  await expect(
    page.getByRole('menuitem', { name: 'Context Usage' }),
  ).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('header right-panel toggle stays available on diagnostics-only home views', async ({
  page,
}) => {
  await mockContextRoutes(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(
    `/e2e/fixtures/managed-usability.html?session=${RP_SESSION_2}&home=1`,
  );
  await page
    .locator('[data-web-shell-composer-editor]')
    .first()
    .waitFor({ state: 'visible' });
  // Before the panel opens, the only toggle is the header one (not the
  // panel's own close button), so this pins rightPanelAvailable's diagnostics
  // branch rather than matching the panel close control.
  const toggle = page.locator('button[aria-label="Toggle right panel"]');
  await expect(toggle).toHaveCount(1);
  await expect(toggle).toBeVisible();
  await toggle.click();
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  // S4 contract: the toggle carries no kind and there is no auto-open
  // fallback; the empty state offers the registered contributions.
  const actions = page.locator('[data-testid="right-panel-empty-actions"]');
  await expect(actions).toBeVisible();
  await expect(actions).toContainText('Usage & Time');
  await expect(actions).toContainText('Context Usage');
  await actions.getByRole('button', { name: 'Usage & Time' }).click();
  await expect(page.getByRole('tab', { name: 'Usage & Time' })).toBeVisible();
  await expect(aside).not.toContainText('Outputs');
  expect(errors).toEqual([]);
});

test('re-clicking the context ring re-opens a closed context tab', async ({
  page,
}) => {
  await mockContextRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  await openContextPanel(page);
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toBeVisible();
  // Close the context tab, leaving the panel mounted with an empty tab strip.
  await aside.locator('button[aria-label="Close Context Usage"]').click();
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toHaveCount(0);
  // A second identical open request must re-create the tab.
  await openContextPanel(page);
  await expect(page.getByRole('tab', { name: 'Context Usage' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('closing the ring-opened panel restores focus to the ring', async ({
  page,
}) => {
  await mockContextRoutes(page);
  const errors = await openManagedSession(page, RP_SESSION_1);
  const ring = page.locator('[data-web-shell-context-usage]');
  await ring.focus();
  await page.keyboard.press('Enter');
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  const aside = page.locator('aside[aria-label="Right panel"]');
  await expect(aside).toBeVisible();
  // The docked panel closes via its own toggle/close control (Escape is the
  // drawer path); focus must return to the ring that opened it.
  await aside.locator('button[aria-label="Toggle right panel"]').click();
  await expect(aside).toHaveCount(0);
  await expect(ring).toBeFocused();
  expect(errors).toEqual([]);
});
