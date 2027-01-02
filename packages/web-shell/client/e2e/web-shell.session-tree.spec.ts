import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './utils/test';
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

test('renders collapsed child status, aligned branches, 5th-root expansion and the parent breadcrumb', async ({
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
    page
      .locator('[data-sidebar-workspace] [class*="sessionRow"]')
      .filter({ hasText: name })
      .first();

  await expect(row('Release Coordination')).toBeVisible();
  await expect(row('Fifth Root Parent')).toBeVisible();

  // Collapsed parent carries count badge + approval rollup, and Activity bell lights up.
  const firstBadge = row('Release Coordination').locator(
    '[data-web-shell-session-tree-count]',
  );
  await expect(firstBadge).toHaveText('1·2');
  await expect(firstBadge).toHaveAccessibleName(
    '2 sub-sessions · Waiting for approval: 1',
  );
  await expect(firstBadge).toHaveAttribute('data-child-status', 'approval');
  await expect(page.locator('[data-activity-attention]')).toBeVisible();

  await maybeShot(page, 'desktop-collapsed.png');

  // Expand the 1st and 5th roots: 5th root children must not be clipped by preview limit 5.
  const chevron = firstBadge.locator('[class*="sessionTreeChevron"]');
  await chevron.click();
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

  // The gutter carries the tree without pushing child titles inward.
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
  expect(Math.abs(childTitleBox!.x - parentTitleBox!.x)).toBeLessThanOrEqual(
    0.5,
  );
  const arrow = await chevron.boundingBox();
  expect(arrow!.x + arrow!.width).toBeLessThanOrEqual(parentTitleBox!.x);
  const status = await row('Approval Sub-task')
    .locator('[class*="sessionStatusSlot"]')
    .boundingBox();
  expect(status!.x).toBeGreaterThanOrEqual(
    childTitleBox!.x + childTitleBox!.width,
  );
  await expect(row('Background Audit')).toHaveCSS('height', '32px');

  // Desktop hover stability: hovering a parent row must not slide the
  // count out from under the pointer, and its More button must align with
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

  // The selected background starts after the curve. The last branch ends
  // where its curve starts, without a vertical tail below the final child.
  const branch = (name: string) =>
    row(name).evaluate((el) => {
      const curve = getComputedStyle(el, '::before');
      const rail = getComputedStyle(el, '::after');
      return {
        curveEnd: parseFloat(curve.left) + parseFloat(curve.width),
        radius: curve.borderBottomLeftRadius,
        railEnd: parseFloat(rail.top) + parseFloat(rail.height),
        curveTop: parseFloat(curve.top),
        height: el.clientHeight,
      };
    });
  const selected = await branch('Approval Sub-task');
  expect(selected.curveEnd).toBeLessThanOrEqual(0);
  expect(selected.radius).toBe('6px');
  expect(selected.railEnd).toBe(selected.height);
  const last = await branch('Background Audit');
  expect(last.railEnd).toBe(last.curveTop);

  await maybeShot(page, 'desktop-child-header.png');

  await breadcrumb.click();
  await expect(breadcrumb).toBeHidden();
  await expect(row('Release Coordination')).toHaveAttribute(
    'aria-current',
    'page',
  );
});

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      viewport: touch
        ? { width: 390, height: 844 }
        : { width: 1440, height: 900 },
      hasTouch: touch,
      isMobile: touch,
    });

    test('aligns child previews and keeps keyboard focus below the sticky workspace header @smoke', async ({
      page,
    }, testInfo) => {
      const family = (id: string, count: number, updatedAt: string) => [
        makeSession(id, id, { updatedAt }),
        ...Array.from({ length: count }, (_, i) =>
          makeSession(`${id}-${i}`, `Child ${i}`, { parentSessionId: id }),
        ),
      ];
      const scenario = createWebShellDaemonScenario({
        workspaceCwd: WORKSPACE_CWD,
        sessionId: 'docs',
        sessions: [
          ...family('First', 103, '2026-12-01T11:00:00.000Z'),
          ...family('Second', 30, '2026-12-01T10:00:00.000Z'),
          makeSession('docs', 'Documentation'),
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
      await page.goto(
        `/?language=en-US&instanceId=host&instanceType=dsw&theme=${touch ? 'dark' : 'light'}`,
      );
      if (touch) await page.getByLabel('Toggle menu', { exact: true }).click();

      // Leave enough rows below the first family to keep the header pinned.
      const badges = page.locator('[data-web-shell-session-tree-count]');
      const preview = page.locator('[data-web-shell-child-preview]').first();
      const base = touch ? 3 : 5;
      const label = 'Show 10 more';
      const children = page.locator('[data-session-tree-depth="1"]');
      const reset = preview.locator('..').getByRole('button', {
        name: 'Collapse',
        exact: true,
      });
      const expectAligned = async () => {
        await expect(preview).toHaveText(label);
        const offset = await preview.evaluate((button) => {
          const title =
            button.parentElement!.previousElementSibling!.querySelector(
              '[data-web-shell-session-title]',
            )!;
          const text = document.createRange();
          text.selectNodeContents(button);
          return (
            text.getBoundingClientRect().left -
            title.getBoundingClientRect().left
          );
        });
        expect(Math.abs(offset)).toBeLessThan(1);
      };
      const expandAndCheckAlignment = async () => {
        await expectAligned();
        await expect(children).toHaveCount(base * 2 + 10);
        await preview.press('Enter');
        await expectAligned();
        await expect(children).toHaveCount(base * 2 + 20);
        await expect(reset).toBeVisible();
        expect(
          await reset.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            const more = el.previousElementSibling!.getBoundingClientRect();
            return (
              rect.left >= more.right &&
              rect.right <= el.parentElement!.getBoundingClientRect().right + 1
            );
          }),
        ).toBe(true);
      };
      await badges.nth(1).click();
      await expect(children).toHaveCount(base);
      await preview.click();
      await expect(children).toHaveCount(base + 10);
      await badges
        .first()
        .evaluate((el) => el.scrollIntoView({ block: 'center' }));
      await badges.first().click();

      await expandAndCheckAlignment();
      await expect(preview).toBeInViewport();
      await page.keyboard.press('Space');
      await expect(children).toHaveCount(base * 2 + 30);
      await expect(preview).toBeFocused();
      await maybeShot(page, touch ? 'touch-batch.png' : 'desktop-batch.png');
      await reset.press('Space');
      await expect(children).toHaveCount(base * 2 + 10);
      await expect(page.locator('[data-web-shell-child-preview]')).toHaveCount(
        2,
      );
      await expect(preview).toHaveText(label);
      await expect(preview).toBeFocused();
      await maybeShot(page, touch ? 'touch-focus.png' : 'desktop-focus.png');
      const header = page.locator('[data-web-shell-workspace-header-sticky]');
      const headerBottom = await header.evaluate(
        (el) => el.getBoundingClientRect().bottom,
      );
      expect(
        await preview.evaluate((el) => el.getBoundingClientRect().top),
      ).toBeGreaterThanOrEqual(headerBottom);
      expect(
        await preview.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(
            document.elementFromPoint(x + width / 2, y + height / 2),
          );
        }),
      ).toBe(true);

      if (touch) {
        await page.setViewportSize({ width: 320, height: 844 });
        await expect(
          page.locator('aside[aria-label="Workspace sidebar"]'),
        ).toHaveAttribute('data-narrow', '');
        await expandAndCheckAlignment();
        await maybeShot(page, 'touch-narrow-batch.png');
        await reset.tap();
        await expect(preview).toBeFocused();
        await expect(preview).toHaveText(label);
      }

      const select = page.getByRole('button', {
        name: 'Select sessions',
        exact: true,
      });
      await select.click();
      await expect(select).toHaveAttribute('aria-pressed', 'true');
      await expandAndCheckAlignment();
    });
  });
}
