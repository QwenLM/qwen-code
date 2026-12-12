import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { COLLAPSED_SESSION_SECTIONS_STORAGE_KEY } from '../components/sidebar/collapsedSessionSections';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const longBranch =
  'feature/session-details-with-a-very-long-branch-name-for-constrained-viewports';

test('persists collapsed session groups across reload @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createOrganizedScenario();
  const daemon = await installScenario(page, scenario, testInfo);

  await gotoSession(page, scenario, daemon);

  const backendSection = page.locator('section[aria-label="Backend"]');
  const backendHeader = backendSection.getByRole('button', {
    name: /^Backend/,
  });
  await expect(backendHeader).toHaveAttribute('aria-expanded', 'true');
  await expect(backendSection).toContainText('API review');

  await backendHeader.click();
  await expect(backendHeader).toHaveAttribute('aria-expanded', 'false');
  await expect(backendSection).not.toContainText('API review');
  await expect
    .poll(async () =>
      page.evaluate(
        (key) => window.localStorage.getItem(key),
        COLLAPSED_SESSION_SECTIONS_STORAGE_KEY,
      ),
    )
    .toBe(JSON.stringify(['group:group-backend']));

  await page.reload();
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );

  const backendAfterReload = page.locator('section[aria-label="Backend"]');
  const backendHeaderAfterReload = backendAfterReload.getByRole('button', {
    name: /^Backend/,
  });
  await expect(backendHeaderAfterReload).toHaveAttribute(
    'aria-expanded',
    'false',
  );
  await expect(backendAfterReload).not.toContainText('API review');
  await expect(page.locator('section[aria-label="Ungrouped"]')).toContainText(
    'Release notes',
  );
});

test('keeps long session details inside a constrained WebShell @smoke', async ({
  page,
}, testInfo) => {
  const longTitle = 'longunbrokensessiontitle'.repeat(24);
  const scenario = createOrganizedScenario(longTitle);
  const daemon = await installScenario(page, scenario, testInfo);

  // Hover details belong to the docked sidebar: inside the mobile drawer the
  // Action Sheet owns row details, so vertical/wrapping containment is checked
  // on docked shells first and horizontal available-width clamping (<360px) is
  // checked below on a collapsed widened-sidebar Home preview at 764px.
  await page.setViewportSize({ width: 1000, height: 500 });
  await gotoSession(page, scenario, daemon);

  const webShellRoot = page.locator(
    '[data-web-shell-root]:not([data-web-shell-gate])',
  );
  const sessionTitle = webShellRoot.getByText(longTitle, { exact: true });
  await expect(sessionTitle).toBeVisible();

  await sessionTitle.hover();
  const details = page.getByRole('dialog', { name: longTitle });
  const title = details.getByText(longTitle, { exact: true });
  const copyAction = details.getByRole('button', {
    name: 'Copy session ID',
  });
  await expect(details).toBeVisible();
  await expect(title).toHaveText(longTitle);
  await expect(copyAction).toBeVisible();
  await expect(
    details.getByText(scenario.sessionId, { exact: true }),
  ).toBeVisible();

  await expectDetailsInsideRoot(webShellRoot, details);

  for (const size of [
    { width: 900, height: 400 },
    { width: 820, height: 320 },
  ]) {
    await page.setViewportSize(size);
    // Close the details popover before re-hovering: at constrained sizes it
    // can flip to cover its own anchor row and intercept the hover.
    await page.mouse.move(0, 0);
    await expect(details).toBeHidden();
    await sessionTitle.hover();
    await expect(details).toBeVisible();
    await expectDetailsInsideRoot(webShellRoot, details);
    await copyAction.scrollIntoViewIfNeeded();
    await expect(copyAction).toBeInViewport();
    await expect(copyAction).toBeVisible();
  }

  for (const [name, value] of Object.entries({
    title,
    workspace: details.getByTitle(scenario.workspaceCwd, { exact: true }),
    sessionId: details.locator('[data-web-shell-session-id]'),
    branch: details.getByTitle(longBranch, { exact: true }),
  })) {
    await test.step(`${name} wraps without clipping`, async () => {
      await expect(value).toHaveCount(1);
      const metrics = await value.evaluate((element) => ({
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
        clientWidth: element.clientWidth,
        scrollWidth: element.scrollWidth,
      }));
      expect(metrics.clientHeight, `${name} wraps`).toBeGreaterThan(
        metrics.lineHeight,
      );
      expect(metrics.scrollHeight, `${name} height`).toBeLessThanOrEqual(
        metrics.clientHeight + 1,
      );
      expect(metrics.scrollWidth, `${name} width`).toBeLessThanOrEqual(
        metrics.clientWidth + 1,
      );
    });
  }
  expect(
    await copyAction.evaluate((button) => {
      const scroller = button.closest('[role="dialog"]')!.firstElementChild!;
      return getComputedStyle(scroller).overscrollBehaviorY;
    }),
  ).toBe('contain');
  await copyAction.click();
  await expect(details).toContainText('Session ID copied');
  await expectDetailsInsideRoot(webShellRoot, details);

  // Exercise the `--radix-popover-content-available-width` horizontal clamp
  // below its 360px ceiling in a docked shell: a docked expanded sidebar caps
  // itself at container/2 (> 380px above the 760px breakpoint), so the right
  // half always exceeds 360px. Collapsing a user-widened (420px) sidebar into
  // the rail at 764px and hovering a session inside its Home preview popover
  // leaves < 360px to the right, forcing the details popover to clamp horizontally.
  await page.evaluate(() => {
    window.localStorage.setItem('qwen-code-web-shell-sidebar-width', '420');
  });
  await page.reload();
  await expect(webShellRoot).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
  await page.setViewportSize({ width: 764, height: 320 });
  const collapseButton = webShellRoot
    .locator(
      'aside[aria-label="Workspace sidebar"] button[aria-label*="Collapse"]',
    )
    .first();
  await expect(collapseButton).toBeVisible();
  await collapseButton.click();
  const homeTrigger = webShellRoot
    .locator(
      '[data-web-shell-home-trigger], [data-web-shell-collapsed-session-trigger]',
    )
    .first();
  await expect(homeTrigger).toBeVisible();
  await homeTrigger.hover();
  const preview = page
    .locator(
      '[data-web-shell-home-popover], [data-web-shell-collapsed-session-switcher]',
    )
    .first();
  await expect(preview).toBeVisible();
  await preview.getByText(longTitle, { exact: true }).hover();
  await expect(details).toBeVisible();
  await expectDetailsInsideRoot(webShellRoot, details);
  // Measure offsetWidth (layout box), not getBoundingClientRect().width: the
  // popover opens with a 100ms zoom-in-95 transform whose mid-animation rect
  // reads < 360px even for an unclamped 360px box.
  const clampedWidth = await details.evaluate((el) => ({
    width: (el as HTMLElement).offsetWidth,
    availableWidth: Number.parseFloat(
      getComputedStyle(el).getPropertyValue(
        '--radix-popover-content-available-width',
      ),
    ),
  }));
  expect(clampedWidth.availableWidth).toBeLessThan(360);
  expect(clampedWidth.width).toBeLessThan(360);
  expect(clampedWidth.width).toBeLessThanOrEqual(
    clampedWidth.availableWidth + 1,
  );
});

async function expectDetailsInsideRoot(
  root: Locator,
  details: Locator,
): Promise<void> {
  await expect
    .poll(async () => {
      const [rootBox, detailsBox] = await Promise.all([
        root.boundingBox(),
        details.boundingBox(),
      ]);
      if (!rootBox || !detailsBox) return false;
      const tolerance = 1;
      return (
        detailsBox.x >= rootBox.x - tolerance &&
        detailsBox.y >= rootBox.y - tolerance &&
        detailsBox.x + detailsBox.width <=
          rootBox.x + rootBox.width + tolerance &&
        detailsBox.y + detailsBox.height <=
          rootBox.y + rootBox.height + tolerance
      );
    })
    .toBe(true);
}

function createOrganizedScenario(
  currentSessionDisplayName = 'E2E Harness Session',
): WebShellDaemonScenario {
  const workspaceCwd =
    '/tmp/qwen-web-shell-e2e/workspaces/feature-session-details/packages/web-shell/client/components/sidebar';
  const sessionId =
    'web-shell-e2e-session-with-a-long-id-that-wraps-across-multiple-lines';
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    capabilities: {
      features: [
        'session_events',
        'permission_vote',
        'session_permission_vote',
        'session_scope_override',
        'workspace_settings',
        'workspace_voice',
        'session_organization',
      ],
    },
    sessionGroups: [
      {
        id: 'group-backend',
        name: 'Backend',
        color: 'green',
        order: 0,
        createdAt: '2026-07-04T00:00:00.000Z',
        updatedAt: '2026-07-04T00:00:00.000Z',
      },
    ],
    sessions: [
      {
        sessionId,
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: currentSessionDisplayName,
        branch: {
          name: longBranch,
          baseBranch: 'main',
        },
        clientCount: 1,
        hasActivePrompt: false,
        groupId: null,
        color: null,
      },
      {
        sessionId: 'session-api-review',
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: 'API review',
        clientCount: 0,
        hasActivePrompt: false,
        groupId: 'group-backend',
        color: null,
      },
      {
        sessionId: 'session-release-notes',
        workspaceCwd,
        createdAt: '2026-07-03T00:00:00.000Z',
        updatedAt: '2026-07-03T00:00:00.000Z',
        displayName: 'Release notes',
        clientCount: 0,
        hasActivePrompt: false,
        groupId: null,
        color: null,
      },
    ],
  });
}

async function installScenario(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
}

async function gotoSession(
  page: Page,
  scenario: WebShellDaemonScenario,
  daemon: MockDaemonController,
): Promise<void> {
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await completeReplay(
    page,
    daemon,
    scenario.sessionId,
    scenario.events.length,
  );
}

async function completeReplay(
  page: Page,
  daemon: MockDaemonController,
  sessionId?: string,
  replayedCount = 0,
): Promise<void> {
  const connection = await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: connection.sessionId,
      replayedCount,
    }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
}
