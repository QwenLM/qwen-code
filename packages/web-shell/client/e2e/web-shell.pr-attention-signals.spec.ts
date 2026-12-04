import { expect, test } from '@playwright/test';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/pr-attention-e2e/project';
const prUrl = 'https://github.com/QwenLM/qwen-code/pull/17417';

test('shows PR attention signals, acknowledges remote/comment alerts across reload, and keeps icons visible @smoke', async ({
  page,
}, testInfo) => {
  const nowIso = new Date().toISOString();
  const fiveMinAgoIso = new Date(Date.now() - 5 * 60_000).toISOString();
  const prs: DaemonSessionPrInfo[] = [
    {
      number: 17417,
      url: prUrl,
      state: 'open',
      activity: {
        observedAt: nowIso,
        commentsObservedAt: nowIso,
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        reviewDecision: 'review_required',
      },
    },
  ];
  const sessions = [
    {
      sessionId: 'pr-attention-session',
      displayName: 'PR attention fixture',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:00:00Z',
      prs,
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'pr-attention-session',
    displayName: 'PR attention fixture',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto('/');
  const badge = page.locator('a[href="' + prUrl + '"]').first();
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('#17417');
  await expect(badge.locator('[data-web-shell-pr-attention]')).toHaveCount(0);
  await expect(badge).not.toHaveAttribute('title');
  await badge.hover();
  const badgeTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  await expect(badgeTooltip).toBeVisible();
  await expect(badgeTooltip).toContainText('Review required');
  await expect(badgeTooltip).toContainText('Synced ');
  await expect(
    page.locator('[data-web-shell-session-details-content]'),
  ).toHaveCount(0);

  // Publish new observation: conflict, failing CI, changes_requested, comment, and remote head change.
  scenario.sessions[0]!.prs = [
    {
      number: 17417,
      url: prUrl,
      state: 'open',
      activity: {
        observedAt: nowIso,
        commentsObservedAt: nowIso,
        headSha: 'b'.repeat(40),
        mergeable: 'conflicting',
        checks: 'failing',
        failingChecks: ['CI / unit', 'CI / lint'],
        reviewDecision: 'changes_requested',
        latestComment: {
          id: 'PRRC_1',
          createdAt: fiveMinAgoIso,
          author: 'octocat',
        },
      },
    },
  ];

  await page.reload();
  await expect(badge).toBeVisible();
  await expect(badge.locator('[data-pr-signal="conflict"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="ci"]')).toHaveText('2');
  await expect(
    badge.locator('[data-pr-signal="changes_requested"]'),
  ).toBeVisible();
  await expect(badge.locator('[data-pr-signal="comment"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="remote"]')).toBeVisible();

  // Hovering the badge opens the rich legend tooltip without also opening the
  // outer session-details popover.
  await badge.hover();
  await expect(badgeTooltip).toBeVisible();
  await expect(badgeTooltip).toContainText('Merge conflict');
  await expect(badgeTooltip).toContainText('CI failing (2)');
  await expect(badgeTooltip).toContainText('CI / unit, CI / lint');
  await expect(badgeTooltip).toContainText('Changes requested');
  await expect(badgeTooltip).toContainText(
    /New comment by @octocat · \d+ min ago/,
  );
  await expect(badgeTooltip).toContainText('Remote head bbbbbbb');
  await expect(badgeTooltip).toContainText('Synced ');
  await expect(
    page.locator('[data-web-shell-session-details-content]'),
  ).toHaveCount(0);

  // Hovering the session title opens the session details popover with the
  // signals expanded inline into readable text rows.
  await page.getByText('PR attention fixture', { exact: true }).first().hover();
  const detailsDialog = page
    .locator('[data-web-shell-session-details-content]')
    .first();
  await expect(detailsDialog).toBeVisible();
  const detailsList = detailsDialog.locator(
    '[data-web-shell-pr-attention-details]',
  );
  await expect(detailsList).toBeVisible();
  await expect(detailsList).toContainText('Merge conflict');
  await expect(detailsList).toContainText('CI failing (2)');
  await expect(detailsList).toContainText('CI / unit, CI / lint');
  await expect(detailsList).toContainText('Changes requested');
  await expect(detailsList).toContainText(
    /New comment by @octocat · \d+ min ago/,
  );
  await expect(detailsList).toContainText('Remote head bbbbbbb');

  // Clicking the badge acknowledges the displayed head and comment (block popup navigation).
  await page.evaluate(() => {
    window.open = () => null;
  });
  await badge.evaluate((el) => {
    el.addEventListener('click', (event) => event.preventDefault());
  });
  await badge.click();
  await expect(badge.locator('[data-pr-signal="comment"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="remote"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="conflict"]')).toBeVisible();
  await expect(
    badge.locator('[data-pr-signal="changes_requested"]'),
  ).toBeVisible();

  // Acknowledgement persists across page reload; approved state shows green check.
  scenario.sessions[0]!.prs = [
    {
      number: 17417,
      url: prUrl,
      state: 'open',
      activity: {
        observedAt: nowIso,
        commentsObservedAt: nowIso,
        headSha: 'b'.repeat(40),
        mergeable: 'mergeable',
        checks: 'passing',
        reviewDecision: 'approved',
        latestComment: {
          id: 'PRRC_1',
          createdAt: fiveMinAgoIso,
          author: 'octocat',
        },
      },
    },
  ];
  await page.reload();
  await expect(badge.locator('[data-pr-signal="approved"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="conflict"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="ci"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="comment"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="remote"]')).toHaveCount(0);
});

test('keeps PR number, lifecycle icon, and attention signals visible on a narrow viewport @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const sessions = [
    {
      sessionId: 'pr-attention-narrow',
      displayName: 'Narrow PR fixture',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:05:00Z',
      prs: [
        {
          number: 17417,
          url: prUrl,
          state: 'open' as const,
          activity: {
            observedAt: '2026-12-01T10:05:00Z',
            headSha: 'b'.repeat(40),
            mergeable: 'conflicting' as const,
            checks: 'failing' as const,
            failingChecks: ['CI / unit'],
            reviewDecision: 'changes_requested' as const,
          },
        },
      ],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'pr-attention-narrow',
    displayName: 'Narrow PR fixture',
    sessions,
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_session_live_state',
        'workspace_session_metadata',
        'workspace_qualified_rest_core',
      ],
    },
  });
  await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto('/');
  const toggleMenu = page.getByRole('button', {
    name: 'Toggle menu',
    exact: true,
  });
  await expect(toggleMenu).toBeVisible();
  await toggleMenu.click();
  const badge = page.locator('a[href="' + prUrl + '"]').first();
  await expect(badge).toBeVisible();
  await expect(badge).toContainText('#17417');
  const lifecycleIcon = badge.locator('svg[class*="sessionPrStateOpen"]');
  await expect(lifecycleIcon).toBeVisible();
  const iconBox = await lifecycleIcon.boundingBox();
  expect(iconBox).not.toBeNull();
  expect(iconBox!.width).toBeGreaterThanOrEqual(10);
  await expect(badge.locator('[data-pr-signal="conflict"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="ci"]')).toHaveText('1');
  await expect(
    badge.locator('[data-pr-signal="changes_requested"]'),
  ).toBeVisible();
  const badgeBox = await badge.boundingBox();
  expect(badgeBox).not.toBeNull();
  expect(badgeBox!.x + badgeBox!.width).toBeLessThanOrEqual(390);
});
