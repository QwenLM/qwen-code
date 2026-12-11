import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/qwen-session-tree-e2e';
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

test('renders collapsed child status badge, unclipped 5th-root expansion, indented children, and parent header breadcrumb', async ({
  page,
}, testInfo) => {
  const sessions: DaemonSessionSummary[] = [
    makeSession('root-1', 'Release Coordination', {
      updatedAt: '2026-12-01T12:00:00.000Z',
    }),
    makeSession('child-1a', 'Approval Sub-task', {
      parentSessionId: 'root-1',
      isWaitingForPermission: true,
      updatedAt: '2026-12-01T12:05:00.000Z',
    }),
    makeSession('child-1b', 'Background Audit', {
      parentSessionId: 'root-1',
      hasActivePrompt: true,
      updatedAt: '2026-12-01T12:04:00.000Z',
    }),
    makeSession('root-2', 'Docs Cleanup', {
      updatedAt: '2026-12-01T11:00:00.000Z',
    }),
    makeSession('root-3', 'Metrics Dashboard', {
      updatedAt: '2026-12-01T10:00:00.000Z',
    }),
    makeSession('root-4', 'Build Pipeline', {
      updatedAt: '2026-12-01T09:00:00.000Z',
    }),
    makeSession('root-5', 'Fifth Root Parent', {
      updatedAt: '2026-12-01T08:30:00.000Z',
    }),
    makeSession('child-5a', 'Fifth Child Alpha', {
      parentSessionId: 'root-5',
      updatedAt: '2026-12-01T08:35:00.000Z',
    }),
    makeSession('child-5b', 'Fifth Child Beta', {
      parentSessionId: 'root-5',
      updatedAt: '2026-12-01T08:34:00.000Z',
    }),
    makeSession('root-6', 'Older Sixth Root', {
      updatedAt: '2026-12-01T07:00:00.000Z',
    }),
  ];

  const scenario = createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: 'root-2',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_organization',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });

  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/?language=en-US&instanceId=host&instanceType=dsw');

  const row = (name: string) =>
    page.locator('[class*="sessionRow"]').filter({ hasText: name }).first();

  await expect(row('Release Coordination')).toBeVisible();
  await expect(row('Fifth Root Parent')).toBeVisible();

  // Collapsed parent carries count badge + approval rollup, and Activity bell lights up.
  const firstBadge = row('Release Coordination').locator(
    '[data-web-shell-session-tree-count]',
  );
  await expect(firstBadge).toHaveText('2');
  await expect(firstBadge).toHaveAttribute('data-child-status', 'approval');
  await expect(page.locator('[data-activity-attention]')).toBeVisible();

  await maybeShot(page, 'desktop-collapsed.png');

  // Expand the 1st and 5th roots: 5th root children must not be clipped by preview limit 5.
  await row('Release Coordination')
    .locator('[class*="sessionTreeToggle"]')
    .click();
  await expect(row('Approval Sub-task')).toBeVisible();
  await expect(row('Background Audit')).toBeVisible();
  await expect(firstBadge).not.toHaveAttribute('data-child-status');

  await row('Fifth Root Parent')
    .locator('[class*="sessionTreeToggle"]')
    .click();
  await expect(row('Fifth Child Alpha')).toBeVisible();
  await expect(row('Fifth Child Beta')).toBeVisible();
  await expect(row('Fifth Child Beta')).toHaveAttribute(
    'data-session-tree-last-child',
    'true',
  );
  await expect(
    page
      .locator('[class*="workspaceSessionBody"] button')
      .filter({ hasText: 'Show 1 more' }),
  ).toBeVisible();

  // Top-level session titles (both parent and ordinary) must align with the
  // workspace folder name's leading text edge (30px axis), while children
  // visibly indent further than their parent.
  const workspaceNameBox = await page
    .locator('[class*="headerContent"] [class*="name"]')
    .filter({ hasText: 'qwen-session-tree-e2e' })
    .first()
    .boundingBox();
  const plainTitleBox = await row('Docs Cleanup')
    .locator('[data-web-shell-session-title]')
    .boundingBox();
  const parentTitleBox = await row('Release Coordination')
    .locator('[data-web-shell-session-title]')
    .boundingBox();
  const childTitleBox = await row('Approval Sub-task')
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

  // Desktop hover stability: hovering a parent row must not slide the inline
  // toggle pill out from under the pointer, and its More button must align with
  // an ordinary row's More button.
  const toggleBeforeHover = await row('Release Coordination')
    .locator('[class*="sessionTreeToggle"]')
    .boundingBox();
  await row('Release Coordination').hover();
  const toggleOnHover = await row('Release Coordination')
    .locator('[class*="sessionTreeToggle"]')
    .boundingBox();
  const parentMoreBox = await row('Release Coordination')
    .locator('[class*="sessionActions"] button')
    .last()
    .boundingBox();
  await row('Docs Cleanup').hover();
  const plainMoreBox = await row('Docs Cleanup')
    .locator('[class*="sessionActions"] button')
    .last()
    .boundingBox();
  expect(toggleBeforeHover).not.toBeNull();
  expect(toggleOnHover).not.toBeNull();
  expect(parentMoreBox).not.toBeNull();
  expect(plainMoreBox).not.toBeNull();
  expect(Math.abs(toggleOnHover!.x - toggleBeforeHover!.x)).toBeLessThanOrEqual(
    0.5,
  );
  expect(Math.abs(parentMoreBox!.x - plainMoreBox!.x)).toBeLessThanOrEqual(0.5);

  await maybeShot(page, 'desktop-expanded.png');

  // Open a child session and verify the header back-to-parent breadcrumb navigates back.
  await row('Approval Sub-task').click();
  const breadcrumb = page.locator('[data-testid="chat-header-parent-session"]');
  await expect(breadcrumb).toBeVisible();
  await expect(breadcrumb).toContainText('Release Coordination');

  // Selected child row must preserve the 2px ::before active marker AND the 1px ::after guide rail.
  const selectedChildPseudos = await row('Approval Sub-task').evaluate((el) => {
    const before = getComputedStyle(el, '::before');
    const after = getComputedStyle(el, '::after');
    return {
      beforeWidth: before.width,
      beforeHeight: before.height,
      beforeLeft: before.left,
      afterWidth: after.width,
      afterLeft: after.left,
      afterContent: after.content,
    };
  });
  expect(selectedChildPseudos.beforeWidth).toBe('2px');
  expect(selectedChildPseudos.beforeHeight).toBe('14px');
  expect(selectedChildPseudos.beforeLeft).toBe('3px');
  expect(selectedChildPseudos.afterWidth).toBe('1px');
  expect(selectedChildPseudos.afterContent).not.toBe('none');

  await maybeShot(page, 'desktop-child-header.png');

  await breadcrumb.click();
  await expect(breadcrumb).toBeHidden();
  await expect(row('Release Coordination')).toHaveAttribute(
    'aria-current',
    'page',
  );
});
