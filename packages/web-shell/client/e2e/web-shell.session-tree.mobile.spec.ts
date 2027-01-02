import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './utils/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/qwen-session-tree-mobile-e2e';
const SHOT_DIR = process.env['SESSION_TREE_SHOT_DIR'];

function makeSession(
  sessionId: string,
  displayName: string,
  patch: Partial<DaemonSessionSummary> = {},
): DaemonSessionSummary {
  return {
    sessionId,
    workspaceCwd: WORKSPACE_CWD,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-01T08:00:00.000Z',
    displayName,
    clientCount: 0,
    hasActivePrompt: false,
    ...patch,
  };
}

async function maybeShot(
  page: import('@playwright/test').Page,
  filename: string,
) {
  if (!SHOT_DIR) return;
  mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: join(SHOT_DIR, filename) });
}

test('enlarges session tree touch toggle, indents children, and shows mobile parent breadcrumb @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: 'root-2',
    sessions: [
      makeSession('root-1', 'Mobile Parent Task', {
        updatedAt: '2026-12-01T12:00:00.000Z',
      }),
      makeSession('child-1a', 'Child Needs Input', {
        parentSessionId: 'root-1',
        isWaitingForUserQuestion: true,
        updatedAt: '2026-12-01T12:05:00.000Z',
      }),
      makeSession('child-1b', 'Child Follow-up', {
        parentSessionId: 'root-1',
        updatedAt: '2026-12-01T12:04:00.000Z',
      }),
      makeSession('root-2', 'Current Mobile Chat', {
        updatedAt: '2026-12-01T11:00:00.000Z',
      }),
    ],
    capabilities: {
      features: [
        'session_events',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });

  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');

  // Open the mobile sidebar drawer.
  await page.locator('button[aria-label="Toggle menu"]').click();
  const row = (name: string) =>
    page.locator('[class*="sessionRow"]').filter({ hasText: name }).first();

  await expect(row('Mobile Parent Task')).toBeVisible();
  const toggle = row('Mobile Parent Task').locator(
    '[class*="sessionTreeToggle"]',
  );
  const badge = row('Mobile Parent Task').locator(
    '[data-web-shell-session-tree-count]',
  );
  await expect(badge).toHaveText('1 2');
  await expect(badge.locator('[data-child-status-segment="input"]')).toHaveText(
    '1',
  );
  await expect(badge.locator('[data-child-total="2"]')).toHaveText('2');
  await expect(badge).toHaveAccessibleName(
    '2 sub-sessions · User input needed: 1',
  );
  await expect(badge).toHaveAttribute('data-child-status', 'input');

  // Touch drawer inline toggle pill must provide a comfortable hit target.
  const toggleBox = await toggle.boundingBox();
  expect(toggleBox).not.toBeNull();
  expect(toggleBox!.width).toBeGreaterThanOrEqual(36);
  expect(toggleBox!.height).toBeGreaterThanOrEqual(28);

  await maybeShot(page, `${testInfo.project.name}-drawer-collapsed.png`);

  // Tapping the toggle expands children without closing the drawer or opening the parent.
  await toggle.tap();
  await expect(row('Child Needs Input')).toBeVisible();
  await expect(row('Child Follow-up')).toBeVisible();

  // Top-level session titles must align with the workspace folder name's
  // leading text edge (30px axis), and children visibly indent further.
  const workspaceNameBox = await page
    .locator('[class*="headerContent"] [class*="name"]')
    .filter({ hasText: 'qwen-session-tree-mobile-e2e' })
    .first()
    .boundingBox();
  const plainTitleBox = await row('Current Mobile Chat')
    .locator('[data-web-shell-session-title]')
    .boundingBox();
  const parentTitleBox = await row('Mobile Parent Task')
    .locator('[data-web-shell-session-title]')
    .boundingBox();
  const childTitleBox = await row('Child Needs Input')
    .locator('[data-web-shell-session-title]')
    .boundingBox();
  expect(workspaceNameBox).not.toBeNull();
  expect(plainTitleBox).not.toBeNull();
  expect(parentTitleBox).not.toBeNull();
  expect(childTitleBox).not.toBeNull();
  expect(Math.abs(parentTitleBox!.x - workspaceNameBox!.x)).toBeLessThanOrEqual(
    1,
  );
  expect(Math.abs(parentTitleBox!.x - plainTitleBox!.x)).toBeLessThanOrEqual(
    0.5,
  );
  expect(childTitleBox!.x - parentTitleBox!.x).toBeGreaterThanOrEqual(12);

  // Every row's trailing More button must share the exact same horizontal column.
  const moreBoxes = await Promise.all(
    [
      'Mobile Parent Task',
      'Child Needs Input',
      'Child Follow-up',
      'Current Mobile Chat',
    ].map((name) =>
      row(name).locator('button[aria-label="More actions"]').boundingBox(),
    ),
  );
  for (const box of moreBoxes) {
    expect(box).not.toBeNull();
    expect(Math.abs(box!.x - moreBoxes[0]!.x)).toBeLessThanOrEqual(0.5);
  }

  await maybeShot(page, `${testInfo.project.name}-drawer-expanded.png`);

  // Open the child session and verify compact mobile parent button + no horizontal overflow.
  await row('Child Needs Input').tap();
  const breadcrumb = page.locator('[data-testid="chat-header-parent-session"]');
  await expect(breadcrumb).toBeVisible();
  await expect(breadcrumb).toHaveAttribute(
    'aria-label',
    'Back to parent session: Mobile Parent Task',
  );

  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  await maybeShot(page, `${testInfo.project.name}-child-header.png`);

  await breadcrumb.tap();
  await expect(breadcrumb).toBeHidden();
});
