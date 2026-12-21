import { expect, test, type Locator } from './utils/test';
import type { DaemonSessionPrInfo } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/pr-attention-e2e/project';
const prUrl = 'https://github.com/QwenLM/qwen-code/pull/17417';

// The pending-checks icon must stay static at every render site, so walk the
// icon plus every ancestor up to `boundarySelector` rather than a fixed set of
// layers: a spin anywhere in that subtree is a regression. The boundary keeps
// the walk inside the site's own container — the Radix tooltip content node
// above it carries an intentional enter/exit animation.
async function expectStaticPendingIcon(
  row: Locator,
  boundarySelector: string,
): Promise<void> {
  const probe = await row.evaluate((el, boundary) => {
    const animated: string[] = [];
    const record = (node: Element, label: string) => {
      const name = getComputedStyle(node).animationName;
      if (name !== 'none') animated.push(`${label}=${name}`);
    };
    const leaf = el.querySelector('svg');
    if (leaf) record(leaf, 'leaf');
    let node: Element | null = el;
    let walked = 0;
    let reachedBoundary = false;
    while (node) {
      record(node, `${node.tagName.toLowerCase()}#${walked}`);
      walked += 1;
      if (node.matches(boundary)) {
        reachedBoundary = true;
        break;
      }
      node = node.parentElement;
    }
    return { animated, walked, reachedBoundary, hasLeaf: leaf !== null };
  }, boundarySelector);
  // A missing icon or an unreachable boundary would otherwise let the walk
  // report "no animation" without having inspected the intended subtree.
  expect(probe.hasLeaf).toBe(true);
  expect(probe.reachedBoundary).toBe(true);
  expect(probe.walked).toBeGreaterThanOrEqual(2);
  expect(probe.animated).toEqual([]);
}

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
  const badge = page.locator('[data-web-shell-pr-badge]').first();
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
  await expect(badge).toHaveAttribute('aria-label', /Approved/);
  await expect(badge).not.toHaveAttribute('aria-label', /Checks pending/);
  await expect(badge.locator('[data-pr-signal="approved"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="ci_pending"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="conflict"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="ci"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="comment"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="remote"]')).toHaveCount(0);
});

test('shows static pending CI indicator, keeps it across click, and clears on passing @smoke', async ({
  page,
}, testInfo) => {
  const nowIso = new Date().toISOString();
  const pendingOnlyUrl = 'https://github.com/QwenLM/qwen-code/pull/17418';
  const sessions = [
    {
      sessionId: 'pr-pending-approved',
      displayName: 'Pending CI approved fixture',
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
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'b'.repeat(40),
            mergeable: 'mergeable' as const,
            checks: 'pending' as const,
            reviewDecision: 'approved' as const,
          },
        },
      ],
    },
    {
      sessionId: 'pr-pending-only',
      displayName: 'Pending CI only fixture',
      workspaceCwd,
      clientCount: 0,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:04:00Z',
      prs: [
        {
          number: 17418,
          url: pendingOnlyUrl,
          state: 'open' as const,
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'c'.repeat(40),
            mergeable: 'mergeable' as const,
            checks: 'pending' as const,
            reviewDecision: 'review_required' as const,
          },
        },
      ],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'pr-pending-approved',
    displayName: 'Pending CI approved fixture',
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
  const badge = page.locator('[data-web-shell-pr-badge]').first();
  const pendingOnlyBadge = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Pending CI only fixture' })
    .first()
    .locator('[data-web-shell-pr-badge]')
    .first();
  await expect(badge).toBeVisible();
  await expect(pendingOnlyBadge).toBeVisible();

  // Pending-only PR lights up the static muted icon even without other badge signals.
  await expect(pendingOnlyBadge).toHaveAttribute(
    'aria-label',
    /Checks pending/,
  );
  await expect(
    pendingOnlyBadge.locator('[data-pr-signal="ci_pending"]'),
  ).toBeVisible();
  await expect(
    pendingOnlyBadge.locator('[data-pr-signal="approved"]'),
  ).toHaveCount(0);

  // Approved + pending PR displays both icons and accessible labels, with zero CSS
  // animation from the leaf SVG up through the signal wrapper, attention group and
  // badge anchor.
  await expect(badge).toHaveAttribute('aria-label', /Checks pending/);
  await expect(badge).toHaveAttribute('aria-label', /Approved/);
  await expect(badge.locator('[data-pr-signal="approved"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="ci_pending"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="conflict"]')).toHaveCount(0);
  await expect(badge.locator('[data-pr-signal="ci"]')).toHaveCount(0);
  for (const target of [pendingOnlyBadge, badge]) {
    await expectStaticPendingIcon(
      target.locator('[data-pr-signal="ci_pending"]'),
      '[data-web-shell-pr-badge]',
    );
  }

  const badgeTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  await badge.hover();
  await expect(badgeTooltip).toBeVisible();
  await expect(
    badgeTooltip.locator('[data-pr-signal="ci_pending"]'),
  ).toBeVisible();
  await expect(
    badgeTooltip.locator('[data-pr-signal="ci_pending"]'),
  ).toContainText('Checks pending');
  await expectStaticPendingIcon(
    badgeTooltip.locator('[data-pr-signal="ci_pending"]'),
    '[data-web-shell-pr-badge-tooltip]',
  );
  await expect(
    badgeTooltip.locator('[data-pr-signal="approved"]'),
  ).toBeVisible();
  await expect(
    badgeTooltip.locator('[data-pr-signal="approved"]'),
  ).toContainText('Approved');

  // Session details popover expands the same non-aria-hidden Checks pending row inline.
  await page
    .getByText('Pending CI approved fixture', { exact: true })
    .first()
    .hover();
  const detailsDialog = page
    .locator('[data-web-shell-session-details-content]')
    .first();
  await expect(detailsDialog).toBeVisible();
  const detailsList = detailsDialog.locator(
    '[data-web-shell-pr-attention-details]',
  );
  await expect(
    detailsList.locator('[data-pr-signal="ci_pending"]'),
  ).toBeVisible();
  await expect(
    detailsList.locator('[data-pr-signal="ci_pending"]'),
  ).toContainText('Checks pending');
  await expectStaticPendingIcon(
    detailsList.locator('[data-pr-signal="ci_pending"]'),
    '[data-web-shell-pr-attention-details]',
  );

  // Clicking the badge does not clear pending CI (absolute PR state).
  await page.evaluate(() => {
    window.open = () => null;
  });
  await badge.evaluate((el) => {
    el.addEventListener('click', (event) => event.preventDefault());
  });
  await badge.click();
  await expect(badge.locator('[data-pr-signal="ci_pending"]')).toBeVisible();
  await expect(badge).toHaveAttribute('aria-label', /Checks pending/);

  // Once CI finishes passing, ci_pending clears while approved stays visible.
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
      },
    },
  ];
  await page.reload();
  await expect(badge).toHaveAttribute('aria-label', /Approved/);
  await expect(badge).not.toHaveAttribute('aria-label', /Checks pending/);
  await expect(badge.locator('[data-pr-signal="approved"]')).toBeVisible();
  await expect(badge.locator('[data-pr-signal="ci_pending"]')).toHaveCount(0);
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
  // Inside the drawer the badge is an in-app trigger, not an external anchor:
  // tapping it opens the Action Sheet, which still carries the GitHub link.
  const badge = page.locator('button[data-web-shell-pr-badge]').first();
  await expect(badge).toBeVisible();
  await expect(page.locator('a[href="' + prUrl + '"]')).toHaveCount(0);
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

  await badge.click();
  const sheet = page.locator('[data-web-shell-session-action-sheet]');
  await expect(sheet).toBeVisible();
  await expect(
    sheet.locator('[data-web-shell-session-pr-open-console="17417"]'),
  ).toBeVisible();
});

test('keeps focus-open legend exclusive with details popover and scrolls long CI names within viewport @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  const nowIso = new Date().toISOString();
  const fiveMinAgoIso = new Date(Date.now() - 5 * 60_000).toISOString();
  const longChecks = Array.from(
    { length: 5 },
    (_, i) => `CI / long-check-${i + 1}-${'x'.repeat(235)}`,
  );
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'pr-attention-long-ci',
    displayName: 'Long CI fixture',
    sessions: [
      {
        sessionId: 'pr-attention-long-ci',
        displayName: 'Long CI fixture',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: nowIso,
        prs: [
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
            },
          },
        ],
      },
    ],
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
  const badge = page.locator('[data-web-shell-pr-badge]').first();
  await expect(badge).toBeVisible();

  // Deliver long failing checks + all remaining attention signals after baseline.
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
        failingChecks: longChecks,
        failingChecksTotal: 5,
        reviewDecision: 'changes_requested',
        latestComment: {
          id: 'PRRC_long_1',
          createdAt: fiveMinAgoIso,
          author: 'octocat',
        },
      },
    },
  ];
  await page.reload();
  await expect(badge).toBeVisible();

  const badgeTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  const detailsDialog = page
    .locator('[data-web-shell-session-details-content]')
    .first();
  const title = page.getByText('Long CI fixture', { exact: true }).first();

  // 1. Focus-open legend + hover same session's title must stay exclusive.
  await page.mouse.move(10, 10);
  await badge.focus();
  await expect(badgeTooltip).toBeVisible();
  await expect(detailsDialog).toHaveCount(0);

  await title.hover();
  await expect(detailsDialog).toBeVisible();
  await page.waitForTimeout(200);
  await expect(badgeTooltip).toHaveCount(0);

  // Sliding the pointer from the title back onto the still-focused PR badge
  // reopens the badge legend and closes the outer details popover.
  await badge.hover();
  await expect(badgeTooltip).toBeVisible();
  await expect(detailsDialog).toHaveCount(0);

  // Reverse: focusing the PR badge while details popover is open closes it.
  await title.hover();
  await expect(detailsDialog).toBeVisible();
  await badge.evaluate((el) => (el as HTMLElement).blur());
  await badge.focus();
  await expect(badgeTooltip).toBeVisible();
  await expect(detailsDialog).toHaveCount(0);

  // Hovering a sibling PR badge while the first badge is focused keeps only
  // one badge tooltip visible at a time.
  const secondBadge = page.locator('[data-web-shell-pr-badge]').nth(1);
  if ((await secondBadge.count()) > 0) {
    await secondBadge.hover();
    await page.waitForTimeout(250);
    await expect(
      page.locator('[data-web-shell-pr-badge-tooltip-content]'),
    ).toHaveCount(1);
  }

  // 2. Hover PR badge with 5 x 256-char failing checks: tooltip stays inside
  // the 720px viewport, remains open when moving into it, and scrolls to the
  // later signals and sync timestamp.
  await badge.evaluate((el) => (el as HTMLElement).blur());
  await page.mouse.move(10, 10, { steps: 5 });
  await expect(badgeTooltip).toHaveCount(0);

  await badge.hover();
  await expect(badgeTooltip).toBeVisible();
  const tooltipBox = await badgeTooltip.boundingBox();
  expect(tooltipBox).not.toBeNull();
  expect(tooltipBox!.y).toBeGreaterThanOrEqual(0);
  expect(tooltipBox!.y + tooltipBox!.height).toBeLessThanOrEqual(720);

  const tooltipScrollMetrics = await badgeTooltip.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(tooltipScrollMetrics.scrollHeight).toBeGreaterThan(
    tooltipScrollMetrics.clientHeight,
  );

  // Move pointer inside the legend and scroll to the bottom rows.
  await page.mouse.move(
    tooltipBox!.x + tooltipBox!.width / 2,
    tooltipBox!.y + tooltipBox!.height / 2,
  );
  await page.waitForTimeout(250);
  await expect(badgeTooltip).toBeVisible();

  await page.mouse.wheel(0, 2000);
  await expect
    .poll(() => badgeTooltip.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  const settledTooltipBox = await badgeTooltip.boundingBox();
  expect(settledTooltipBox).not.toBeNull();
  expect(settledTooltipBox!.y).toBeGreaterThanOrEqual(0);
  expect(settledTooltipBox!.y + settledTooltipBox!.height).toBeLessThanOrEqual(
    720,
  );
  const syncedMeta = badgeTooltip.locator('[data-pr-meta]');
  await expect(syncedMeta).toBeVisible();
  const metaBox = await syncedMeta.boundingBox();
  expect(metaBox).not.toBeNull();
  expect(metaBox!.y + metaBox!.height).toBeLessThanOrEqual(
    settledTooltipBox!.y + settledTooltipBox!.height + 2,
  );

  // 3. Hover session title: the details popover also constrains long CI checks
  // inside the 720px viewport with its own scroll container.
  await title.hover();
  await expect(detailsDialog).toBeVisible();
  const detailsBox = await detailsDialog.boundingBox();
  expect(detailsBox).not.toBeNull();
  expect(detailsBox!.y).toBeGreaterThanOrEqual(0);
  expect(detailsBox!.y + detailsBox!.height).toBeLessThanOrEqual(720);
  const detailsScroll = detailsDialog.locator(
    '[data-web-shell-session-details-scroll]',
  );
  const detailsMetrics = await detailsScroll.evaluate((el) => ({
    scrollHeight: el.scrollHeight,
    clientHeight: el.clientHeight,
  }));
  expect(detailsMetrics.scrollHeight).toBeGreaterThan(
    detailsMetrics.clientHeight,
  );
  await page.mouse.move(
    detailsBox!.x + detailsBox!.width / 2,
    detailsBox!.y + detailsBox!.height / 2,
  );
  await page.mouse.wheel(0, 2000);
  await expect
    .poll(() => detailsScroll.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(0);
  await expect(detailsDialog.locator('[data-pr-meta]')).toBeVisible();
});

test('surfaces unresolved review threads, ready-to-merge convergence, and draft PR state end-to-end @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const prThreadsUrl = 'https://github.com/QwenLM/qwen-code/pull/19550';
  const prReadyUrl = 'https://github.com/QwenLM/qwen-code/pull/19551';
  const prDraftUrl = 'https://github.com/QwenLM/qwen-code/pull/19552';
  const nowIso = new Date().toISOString();

  const sessions = [
    {
      sessionId: 'sess-threads',
      displayName: 'PR with unresolved review threads',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:03:00Z',
      prs: [
        {
          number: 19550,
          url: prThreadsUrl,
          state: 'open' as const,
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'a'.repeat(40),
            mergeable: 'mergeable' as const,
            mergeStateStatus: 'blocked' as const,
            checks: 'passing' as const,
            reviewDecision: 'approved' as const,
            unresolvedReviewThreads: 3,
          },
        },
      ] as DaemonSessionPrInfo[],
    },
    {
      sessionId: 'sess-ready',
      displayName: 'PR ready to merge',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:02:00Z',
      prs: [
        {
          number: 19551,
          url: prReadyUrl,
          state: 'open' as const,
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'b'.repeat(40),
            mergeable: 'mergeable' as const,
            mergeStateStatus: 'clean' as const,
            checks: 'passing' as const,
            reviewDecision: 'approved' as const,
          },
        },
      ] as DaemonSessionPrInfo[],
    },
    {
      sessionId: 'sess-draft',
      displayName: 'Draft PR',
      workspaceCwd,
      clientCount: 1,
      hasActivePrompt: false,
      updatedAt: '2026-12-01T10:01:00Z',
      prs: [
        {
          number: 19552,
          url: prDraftUrl,
          state: 'open' as const,
          activity: {
            observedAt: nowIso,
            commentsObservedAt: nowIso,
            headSha: 'c'.repeat(40),
            isDraft: true,
            mergeable: 'mergeable' as const,
            mergeStateStatus: 'draft' as const,
            checks: 'passing' as const,
          },
        },
      ] as DaemonSessionPrInfo[],
    },
  ];
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'sess-threads',
    displayName: 'PR with unresolved review threads',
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

  // 1. Unresolved threads PR shows amber thread count and Approved (NOT ready_to_merge).
  const threadsBadge = page.locator('[data-web-shell-pr-badge]').first();
  await expect(threadsBadge).toBeVisible();
  await expect(
    threadsBadge.locator('[data-pr-signal="unresolved_threads"]'),
  ).toHaveText('3');
  await expect(
    threadsBadge.locator('[data-pr-signal="approved"]'),
  ).toBeVisible();
  await expect(
    threadsBadge.locator('[data-pr-signal="ready_to_merge"]'),
  ).toHaveCount(0);

  await threadsBadge.focus();
  const threadsTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  await expect(threadsTooltip).toBeVisible();
  await expect(
    threadsTooltip.locator('[data-pr-signal="unresolved_threads"]'),
  ).toContainText('3 unresolved review threads');

  // 2. Ready-to-merge PR collapses Approved into Ready to merge on the badge,
  // while keeping both rows in the legend.
  const readyBadge = page.locator('[data-web-shell-pr-badge]').nth(1);
  await expect(readyBadge).toBeVisible();
  await expect(
    readyBadge.locator('[data-pr-signal="ready_to_merge"]'),
  ).toBeVisible();
  await expect(readyBadge.locator('[data-pr-signal="approved"]')).toHaveCount(
    0,
  );
  await readyBadge.focus();
  const readyTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  await expect(readyTooltip).toBeVisible();
  await expect(
    readyTooltip.locator('[data-pr-signal="ready_to_merge"]'),
  ).toContainText('Ready to merge');
  await expect(
    readyTooltip.locator('[data-pr-signal="approved"]'),
  ).toContainText('Approved');

  // 3. Draft PR carries Draft aria-label and never shows ready_to_merge.
  const draftBadge = page.locator('[data-web-shell-pr-badge]').nth(2);
  await expect(draftBadge).toBeVisible();
  await expect(draftBadge).toHaveAttribute('aria-label', /Draft/);
  await expect(
    draftBadge.locator('[data-pr-signal="ready_to_merge"]'),
  ).toHaveCount(0);

  // 4. Once threads are resolved and GitHub reports CLEAN, the badge flips to Ready to merge.
  scenario.sessions[0]!.prs = [
    {
      number: 19550,
      url: prThreadsUrl,
      state: 'open',
      activity: {
        observedAt: new Date(Date.now() + 60_000).toISOString(),
        commentsObservedAt: new Date(Date.now() + 60_000).toISOString(),
        headSha: 'a'.repeat(40),
        mergeable: 'mergeable',
        mergeStateStatus: 'clean',
        checks: 'passing',
        reviewDecision: 'approved',
      },
    },
  ];
  await page.reload();
  await expect(threadsBadge).toBeVisible();
  await expect(
    threadsBadge.locator('[data-pr-signal="unresolved_threads"]'),
  ).toHaveCount(0);
  await expect(
    threadsBadge.locator('[data-pr-signal="ready_to_merge"]'),
  ).toBeVisible();
});

test('promotes active PRs ahead of merged tail PRs in badge, tooltip summary, and details popover', async ({
  page,
}, testInfo) => {
  const nowIso = new Date().toISOString();
  const pr101Url = 'https://github.com/QwenLM/qwen-code/pull/101';
  const pr102Url = 'https://github.com/QwenLM/qwen-code/pull/102';
  const pr103Url = 'https://github.com/QwenLM/qwen-code/pull/103';
  const pr104Url = 'https://github.com/QwenLM/qwen-code/pull/104';
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: 'active-pr-priority-session',
    displayName: 'Active PR priority fixture',
    sessions: [
      {
        sessionId: 'active-pr-priority-session',
        displayName: 'Active PR priority fixture',
        workspaceCwd,
        clientCount: 1,
        hasActivePrompt: false,
        updatedAt: nowIso,
        prs: [
          {
            number: 101,
            url: pr101Url,
            state: 'open',
            activity: {
              observedAt: nowIso,
              commentsObservedAt: nowIso,
              headSha: '1'.repeat(40),
              mergeable: 'mergeable',
              checks: 'failing',
              failingChecks: ['CI / lint'],
            },
          },
          {
            number: 102,
            url: pr102Url,
            state: 'open',
            activity: {
              observedAt: nowIso,
              commentsObservedAt: nowIso,
              headSha: '2'.repeat(40),
              mergeable: 'mergeable',
              checks: 'passing',
              reviewDecision: 'approved',
            },
          },
          {
            number: 103,
            url: pr103Url,
            state: 'merged',
          },
          {
            number: 104,
            url: pr104Url,
            state: 'closed',
          },
        ],
      },
    ],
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
  const row = page
    .locator('[class*="sessionRow"]')
    .filter({ hasText: 'Active PR priority fixture' })
    .first();
  await expect(row).toBeVisible();

  // Badge promotes newest active PR (#102) over merged/closed tail PRs (#103/#104).
  const badge = row.locator('[data-web-shell-pr-badge]').first();
  await expect(badge).toContainText('#102 +3');
  await expect(badge).toHaveAttribute('data-web-shell-pr-open-console', '');
  await expect(badge.locator('[data-pr-signal="approved"]')).toBeVisible();

  // Badge hover tooltip summarizes the remaining active and terminal PRs.
  await badge.hover();
  const badgeTooltip = page
    .locator('[data-web-shell-pr-badge-tooltip]')
    .first();
  await expect(badgeTooltip).toBeVisible();
  const otherSection = badgeTooltip.locator(
    '[data-web-shell-pr-badge-other-prs]',
  );
  await expect(otherSection).toBeVisible();
  await expect(
    otherSection.locator('[data-web-shell-pr-badge-other-pr="101"]'),
  ).toContainText('CI failing (1)');
  await expect(
    otherSection.locator('[data-web-shell-pr-badge-other-pr="104"]'),
  ).toContainText('Closed');
  await expect(
    otherSection.locator('[data-web-shell-pr-badge-other-pr="103"]'),
  ).toContainText('Merged');

  await testInfo.attach('active-pr-priority-desktop-tooltip', {
    body: await badgeTooltip.screenshot(),
    contentType: 'image/png',
  });

  // Hovering the session title opens the details popover with active PRs first
  // and 2+ terminal PRs collapsed until expanded.
  await row.getByText('Active PR priority fixture').hover();
  const details = page
    .locator('[data-web-shell-session-details-content]')
    .first();
  await expect(details).toBeVisible();
  const visibleGroups = details.locator('[data-web-shell-session-pr-group]');
  await expect(visibleGroups).toHaveCount(2);
  await expect(visibleGroups.nth(0)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '102',
  );
  await expect(visibleGroups.nth(1)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '101',
  );
  const terminalToggle = details.locator(
    '[data-web-shell-session-pr-terminal-toggle]',
  );
  await expect(terminalToggle).toHaveText('Merged / closed PRs (2)');
  await expect(terminalToggle).toHaveAttribute('aria-expanded', 'false');

  await terminalToggle.click();
  await expect(terminalToggle).toHaveAttribute('aria-expanded', 'true');
  await expect(visibleGroups).toHaveCount(4);
  await expect(visibleGroups.nth(2)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '104',
  );
  await expect(visibleGroups.nth(3)).toHaveAttribute(
    'data-web-shell-session-pr-group',
    '103',
  );
});
