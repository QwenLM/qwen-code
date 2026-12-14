import { devices, expect, test, type Locator } from './utils/test';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import {
  FIXED_CAPTURE_TIME,
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

import {
  BROWSER_LAYOUT_TOLERANCE_PX,
  rectanglesAreDisjoint,
  type Rectangle,
} from '../utils/rectangles';

function expectWrappedMetadataLayout(
  boxes: readonly Rectangle[],
  row: Rectangle,
  more: Rectangle,
  label: string,
  title: Rectangle,
): void {
  expect(more.height, label).toBeCloseTo(26, 1);
  // Containment alone passes for a slot stretched across both lines. The
  // actions belong to line 1, so the button's centre must sit on the title's.
  expect(
    Math.abs(more.y + more.height / 2 - (title.y + title.height / 2)),
    `${label}: More actions must be centred on the title line`,
  ).toBeLessThanOrEqual(BROWSER_LAYOUT_TOLERANCE_PX);
  for (const box of [...boxes, more]) {
    expect(box.x, label).toBeGreaterThanOrEqual(
      row.x - BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(box.x + box.width, label).toBeLessThanOrEqual(
      row.x + row.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(box.y, label).toBeGreaterThanOrEqual(
      row.y - BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(box.y + box.height, label).toBeLessThanOrEqual(
      row.y + row.height + BROWSER_LAYOUT_TOLERANCE_PX,
    );
  }
  for (let index = 0; index < boxes.length; index++) {
    const box = boxes[index]!;
    expect(
      rectanglesAreDisjoint(box, more, BROWSER_LAYOUT_TOLERANCE_PX),
      `${label}[${index}]: ${JSON.stringify(box)} vs More ${JSON.stringify(more)}`,
    ).toBe(true);
  }
  for (let first = 0; first < boxes.length; first++) {
    for (let second = first + 1; second < boxes.length; second++) {
      expect(
        rectanglesAreDisjoint(
          boxes[first]!,
          boxes[second]!,
          BROWSER_LAYOUT_TOLERANCE_PX,
        ),
        `${label}: metadata overlaps at ${first}:${second}`,
      ).toBe(true);
    }
  }
}

async function closeMenuWithEscape(menu: Locator) {
  await expect
    .poll(
      () =>
        menu.evaluate((element) => element.contains(document.activeElement)),
      { message: 'Keyboard focus must enter the opened menu before Escape' },
    )
    .toBe(true);
  await menu.press('Escape');
}

test('Detailed session rows keep PR actions and time on one metadata line @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const session = scenario.sessions[0]!;
  session.worktree = {
    slug: 'wt',
    path: '/tmp/wt',
    branch: 'feat/'.repeat(50) + 'restore',
  };
  session.needsContinuation = true;
  scenario.sessions.push(
    {
      sessionId: 'branch-only',
      workspaceCwd: session.workspaceCwd,
      displayName: 'branch-only',
      updatedAt: new Date(
        FIXED_CAPTURE_TIME.getTime() - 45 * 60_000,
      ).toISOString(),
      worktree: {
        slug: 'wt-nav',
        path: '/tmp/wt-nav',
        branch: 'fix/web-shell-mobile-navigation',
      },
    },
    {
      sessionId: 'continue-only',
      workspaceCwd: session.workspaceCwd,
      displayName: 'continue-only',
      updatedAt: new Date(
        FIXED_CAPTURE_TIME.getTime() - 50 * 60_000,
      ).toISOString(),
      needsContinuation: true,
    },
    {
      sessionId: 'plain',
      workspaceCwd: session.workspaceCwd,
      displayName: 'plain',
      updatedAt: new Date(
        FIXED_CAPTURE_TIME.getTime() - 60 * 60_000,
      ).toISOString(),
    },
    { ...session, sessionId: 'older', displayName: 'older' },
  );
  session.updatedAt = new Date(
    FIXED_CAPTURE_TIME.getTime() - 42 * 60_000,
  ).toISOString();
  await page.addInitScript(() =>
    localStorage.setItem('web-shell:session-layout', 'detailed'),
  );
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  const title = page
    .locator('[data-web-shell-session-title]:visible')
    .filter({ hasText: LONG_SESSION_TITLE })
    .first();
  const row = title.locator('..');
  const meta = row.locator('[data-web-shell-session-secondary-meta]');
  await expect(meta.locator('time')).toBeVisible();
  await expect(meta.locator('time')).toHaveText('42m');
  await expect(meta.locator('time')).toHaveAttribute('title', '42 min ago');
  const branch = meta.locator('[data-web-shell-session-worktree]');
  await expect(branch).toHaveAttribute('title', 'feat/'.repeat(50) + 'restore');
  expect(
    await branch.evaluate((el) => {
      const text = el.querySelector('bdi bdi')!.firstChild!;
      const tail = document.createRange();
      tail.setStart(text, text.textContent!.length - 4);
      tail.setEnd(text, text.textContent!.length);
      const box = tail.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      return (
        box.width > 0 &&
        box.left >= bounds.left &&
        box.right <= bounds.right + 1
      );
    }),
  ).toBe(true);
  expect(
    await meta.evaluate((el) => {
      const badge = el.querySelector('[data-web-shell-session-worktree]')!;
      const time = el.querySelector('time')!;
      return (
        time.getBoundingClientRect().left - badge.getBoundingClientRect().right
      );
    }),
  ).toBeGreaterThanOrEqual(6);
  expect(
    await meta
      .locator('time')
      .evaluate((el) => el.scrollWidth <= el.clientWidth),
  ).toBe(true);
  await expect(meta.locator('[class*="sessionContinuation"]')).toBeVisible();
  const pr = meta.locator('[data-web-shell-pr-badge]');
  await expect(pr).toHaveCSS('height', '36px');
  await expect(row).toHaveCSS('height', '56px');
  const titles = page.locator(
    '[data-sidebar-workspace] [data-web-shell-session-title]:visible',
  );
  await expect(titles).toHaveCount(5);
  const branchOnlyBadge = titles
    .nth(1)
    .locator('..')
    .locator('[data-web-shell-session-worktree]');
  expect((await branchOnlyBadge.boundingBox())!.width).toBeGreaterThan(140);
  const continueOnlyTime = titles.nth(2).locator('..').locator('time');
  await expect(continueOnlyTime).toHaveText('50m');
  await expect(continueOnlyTime).toHaveAttribute('title', '50 min ago');
  const plainTitle = titles.nth(3);
  const plainTime = plainTitle.locator('..').locator('time');
  await expect(plainTime).toHaveText('1h ago');
  const date = titles.nth(4).locator('..').locator('time');
  await expect(date).toBeVisible();
  expect(await date.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  expect((await plainTime.boundingBox())!.x).toBe(
    (await plainTitle.boundingBox())!.x,
  );
  const heading = (await title.boundingBox())!;
  const badge = (await pr.boundingBox())!;
  expect(heading.y + heading.height).toBeLessThanOrEqual(badge.y);
  const time = (await meta.locator('time').boundingBox())!;
  expect(time.y + time.height / 2 - heading.y - heading.height / 2).toBeCloseTo(
    21,
  );
  expect(
    await titles.evaluateAll((nodes) =>
      nodes.map((node) => {
        const sessionRow = node.parentElement!;
        const line = getComputedStyle(sessionRow, '::before');
        return [
          sessionRow.offsetHeight,
          line.height === '1px' && line.content !== 'none',
        ];
      }),
    ),
  ).toEqual([
    [56, false],
    [56, true],
    [56, true],
    [56, true],
    [56, false],
  ]);
  expect(
    await meta.evaluate((el) => [
      el.scrollWidth <= el.clientWidth,
      el.scrollHeight <= el.clientHeight,
    ]),
  ).toEqual([true, true]);
  await pr.tap();
  await expect(
    page.locator('[data-web-shell-session-action-sheet]'),
  ).toBeVisible();
});

test('Stacked child rows keep ink breathing room after the position pill @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const parent = scenario.sessions[0]!;
  parent.displayName = 'stack-parent';
  parent.prs = [];
  parent.worktree = undefined;
  const at = (mins: number) =>
    new Date(FIXED_CAPTURE_TIME.getTime() - mins * 60_000).toISOString();
  const pr = (number: number, head: string, base?: string) => ({
    number,
    state: 'open' as const,
    url: `https://github.com/QwenLM/qwen-code/pull/${number}`,
    headRefName: head,
    ...(base ? { baseRefName: base } : {}),
  });
  scenario.sessions.push(
    {
      ...parent,
      sessionId: 'stack-b',
      displayName: 'stack-b',
      parentSessionId: parent.sessionId,
      updatedAt: at(12),
      prs: [pr(52484, 'feat/stack-b')],
      worktree: { slug: 'wt-b', path: '/tmp/wt-b', branch: 'feat/stack-b' },
    },
    {
      ...parent,
      sessionId: 'stack-c',
      displayName: 'stack-c',
      parentSessionId: parent.sessionId,
      updatedAt: at(20),
      prs: [pr(52485, 'feat/stack-c', 'feat/stack-b')],
      worktree: {
        slug: 'wt-c',
        path: '/tmp/wt-c',
        branch: 'feat/web-shell-sidebar-density-overflow',
      },
    },
    {
      // No PR: the pill's neighbour is the branch badge, which carries no
      // inline padding, so this row is the one that pins the 3px margin.
      ...parent,
      sessionId: 'stack-d',
      displayName: 'stack-d',
      parentSessionId: parent.sessionId,
      updatedAt: at(26),
      prs: [],
      worktree: {
        slug: 'wt-d',
        path: '/tmp/wt-d',
        branch: 'feat/stack-d',
        baseBranch: 'feat/stack-b',
      },
    },
  );
  await page.addInitScript(() =>
    localStorage.setItem('web-shell:session-layout', 'detailed'),
  );
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  await page.getByRole('button', { name: 'Toggle menu' }).tap();
  await page.locator('[data-web-shell-session-tree-count]').first().tap();
  const pills = page.locator('[data-web-shell-session-stack]:visible');
  await expect(pills).toHaveCount(3);
  const kinds: string[] = [];
  for (const pill of await pills.all()) {
    const row = pill.locator('..').locator('..');
    await expect(row).toHaveCSS('height', '56px');
    // Ink gap, not box gap: the PR number carries its own inline padding, so
    // measuring to the element edge would overstate the breathing room.
    const measured = await pill.evaluate((el) => {
      const next = el.nextElementSibling!;
      const range = document.createRange();
      range.selectNodeContents(next);
      const rects = Array.from(range.getClientRects()).filter(
        (r) => r.width > 0,
      );
      return {
        kind: next.hasAttribute('data-web-shell-pr-badge') ? 'pr' : 'branch',
        // An empty rect list would make Math.min return Infinity and pass
        // vacuously, so carry the count out and assert on it.
        rectCount: rects.length,
        ink: rects.length
          ? Math.min(...rects.map((r) => r.left)) -
            el.getBoundingClientRect().right
          : null,
      };
    });
    expect(measured.rectCount).toBeGreaterThan(0);
    expect(measured.ink).toBeGreaterThanOrEqual(6);
    kinds.push(measured.kind);
  }
  expect(kinds.sort()).toEqual(['branch', 'pr', 'pr']);
});

test.describe('Chromium CDP drawer gestures', () => {
  test.skip(
    ({ browserName }) => browserName === 'webkit',
    'These gestures require Chromium CDP.',
  );

  test('Drawer menus scope Escape and allow native touch scrolling @smoke', async ({
    browser,
  }, testInfo) => {
    const baseURL = resolveBaseURL(testInfo);
    const context = await browser.newContext({
      ...devices['iPhone 13'],
      viewport: { width: 390, height: 280 },
      baseURL,
      reducedMotion: 'reduce',
    });
    try {
      const page = await context.newPage();
      const scenario = createSessionListDensityScenario();
      scenario.sessions.push({
        ...scenario.sessions.at(-1)!,
        sessionId: 'wide-coarse-continuation',
        displayName: 'Wide coarse continuation metadata',
        needsContinuation: true,
        goal: {
          status: 'active',
          objective: 'Verify metadata outside the narrow-host branch',
          updatedAt: '2026-07-03T00:00:00.000Z',
        },
      });
      const daemon = await installScenario(page, scenario, baseURL);
      await gotoSession(page, scenario, daemon, 'dark');
      const toggle = page.getByRole('button', { name: 'Toggle menu' });
      await toggle.tap();
      const drawer = page.getByRole('dialog', { name: 'Workspace sidebar' });
      const sidebar = drawer.getByRole('complementary', {
        name: 'Workspace sidebar',
      });
      await expect(sidebar).toBeVisible();
      await expect(sidebar).not.toHaveAttribute('data-narrow');
      await expect(sidebar).not.toHaveAttribute('data-ultra-narrow');
      const wideRow = sidebar
        .locator('[data-web-shell-session-title]')
        .filter({ hasText: 'Wide coarse continuation metadata' })
        .locator('..');
      await expect(
        wideRow.locator('[class*="sessionContinuation"]'),
      ).toBeVisible();
      await expect(wideRow).toHaveCSS('flex-wrap', 'wrap');
      const row = sidebar
        .locator('[data-web-shell-session-title]')
        .filter({ hasText: LONG_SESSION_TITLE })
        .locator('..');
      const titleBox = await row
        .locator('[data-web-shell-session-title]')
        .boundingBox();
      if (!titleBox) throw new Error('The long session title is not laid out.');
      expect(titleBox.width).toBeGreaterThan(150);
      const prButton = row.locator('button[data-web-shell-pr-badge]');
      await expect(prButton).toBeVisible();
      // Double-click rename is disabled on touch rows, and the badge only
      // becomes a button on touch, so a rename assertion here cannot fail —
      // the badge's dblclick exclusion is witnessed on the fine-pointer anchor
      // branch in WebShellSidebar.session-pinning.test.tsx instead. What this
      // spec can pin is that the gesture opens the sheet without navigating to
      // another session; drawer survival is asserted after Escape below, since
      // the modal sheet marks the drawer aria-hidden while it is open.
      const sheet = page.locator('[data-web-shell-session-action-sheet]');
      const hrefBefore = page.url();
      await prButton.dblclick();
      await expect(sheet).toBeVisible();
      expect(page.url()).toBe(hrefBefore);
      await sheet.press('Escape');
      await expect(sheet).toHaveCount(0);
      await row
        .getByRole('button', { name: 'More actions', exact: true })
        .tap();
      await expect(sheet).toBeVisible();
      await sheet.press('Escape');
      await expect(sheet).toHaveCount(0);
      const drawerStayedOpen = await drawer.isVisible();
      const more = row.getByRole('button', {
        name: 'More actions',
        exact: true,
      });
      await expect(more).toBeFocused();
      await expect(sidebar).toBeVisible();
      await expect(more).toHaveCSS('opacity', '1');
      await expect(more).toHaveAttribute('aria-expanded', 'false');
      await more.tap();
      await expect(sheet).toBeVisible();
      await sheet.getByRole('button', { name: 'Group' }).tap();
      const groupMenu = sheet.getByRole('menu');
      const groupItem = groupMenu.getByRole('menuitemradio').first();
      await expect(groupItem).toBeVisible();
      await expect(
        page.locator('[data-slot="dropdown-menu-content"]'),
      ).toHaveCount(0);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      await expect(groupItem).toBeFocused();
      await groupItem.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await expect(more).toBeFocused();
      await more.tap();
      await expect(sheet).toBeVisible();
      await expect(
        sidebar.getByRole('textbox', { name: /^Rename:/ }),
      ).toHaveCount(0);
      const scrollContainer = sheet.locator(
        '[data-web-shell-session-action-sheet-scroll]',
      );
      // Wait for the vaul slide-in animation to settle inside the viewport
      // before dispatching coordinate-based CDP touch events.
      let lastBoxY = Number.NaN;
      await expect
        .poll(async () => {
          const box = await scrollContainer.boundingBox();
          if (!box) return false;
          const settled =
            box.y >= 0 &&
            box.y + box.height <= 281 &&
            Math.abs(box.y - lastBoxY) < 0.5;
          lastBoxY = box.y;
          return settled;
        })
        .toBe(true);
      const bounds = await scrollContainer.boundingBox();
      if (!bounds)
        throw new Error('The action sheet scroll area is not laid out.');
      const overflow = await scrollContainer.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      );
      expect(overflow, 'The fixture must force menu overflow').toBeGreaterThan(
        0,
      );
      const client = await context.newCDPSession(page);
      const x = bounds.x + bounds.width / 2;
      const startY = bounds.y + bounds.height * 0.8;
      const endY = bounds.y + bounds.height * 0.2;
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y: startY }],
      });
      for (let step = 1; step <= 4; step++) {
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: startY + ((endY - startY) * step) / 4 }],
        });
        await page.waitForTimeout(40);
      }
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      });
      const scrollTopAfterGesture = await scrollContainer.evaluate(
        (element) => element.scrollTop,
      );
      await testInfo.attach('drawer-menu-interaction', {
        body: JSON.stringify({
          drawerStayedOpen,
          overflow,
          scrollTopAfterGesture,
        }),
        contentType: 'application/json',
      });
      expect(
        drawerStayedOpen,
        'Escape must leave the drawer open after closing its menu',
      ).toBe(true);
      expect(
        scrollTopAfterGesture,
        'A menu swipe must scroll the menu',
      ).toBeGreaterThan(0);
      await sheet.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await more.tap();
      await expect(sheet).toBeVisible();
      await sheet.dblclick({ position: { x: 4, y: 4 } });
      await expect(
        sidebar.getByRole('textbox', { name: /^Rename:/ }),
      ).toHaveCount(0);
      await sheet.press('Escape');
      await expect(sheet).toHaveCount(0);
      await expect(drawer).toBeVisible();
      await expect(more).toBeFocused();
      await more.press('Escape');
      await expect(drawer).toHaveCount(0);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    } finally {
      await context.close();
    }
  });
});

test('A touch embedded host sizes dense rows by its own width @smoke', async ({
  browser,
}, testInfo) => {
  const baseURL = resolveBaseURL(testInfo);
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    viewport: { width: 1000, height: 700 },
    baseURL,
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const scenario = createSessionListDensityScenario();
    scenario.capabilities.features.push('workspace_qualified_rest_core');
    scenario.sessions.push({
      sessionId: 'embedded-density',
      workspaceCwd: scenario.workspaceCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Embedded narrow row with PR and goal metadata',
      clientCount: 0,
      hasActivePrompt: false,
      prs: [
        {
          number: 9517,
          state: 'merged',
          url: 'https://github.com/o/r/pull/9517',
        },
        {
          number: 52484,
          state: 'closed',
          url: 'https://github.com/o/r/pull/52484',
        },
      ],
      goal: {
        status: 'active',
        objective: 'Verify a narrow embedded host',
        updatedAt: '2026-07-03T00:00:00.000Z',
      },
      branch: { name: 'feature/density', baseBranch: 'main' },
    });
    const embeddedMetadata = scenario.sessions.at(-1)!;
    scenario.sessions.push({
      ...embeddedMetadata,
      sessionId: 'embedded-crowded-density',
      displayName: 'Run',
      sourceType: 'default',
      sourceId: 'scheduled_task_run:embedded-density',
      hasActivePrompt: true,
      isWaitingForUserQuestion: true,
      isWaitingForPermission: false,
      needsContinuation: false,
    });
    scenario.sessions.push({
      ...embeddedMetadata,
      sessionId: 'embedded-continuation-density',
      displayName: 'Embedded continuation row with PR and goal metadata',
      hasActivePrompt: false,
      needsContinuation: true,
      isWaitingForUserQuestion: false,
      isWaitingForPermission: false,
    });
    scenario.sessions.push({
      ...embeddedMetadata,
      sessionId: 'embedded-loading-only-density',
      displayName: 'Loading only',
      sourceId: '',
      hasActivePrompt: true,
      isWaitingForUserQuestion: false,
      isWaitingForPermission: false,
      needsContinuation: false,
    });
    scenario.sessions.push({
      ...embeddedMetadata,
      sessionId: 'embedded-status-only-density',
      displayName: 'Loading without PR or goal',
      prs: [],
      goal: undefined,
      sourceId: '',
      hasActivePrompt: true,
    });
    scenario.sessions.push({
      ...embeddedMetadata,
      sessionId: 'embedded-single-line-density',
      displayName: 'A',
      prs: [
        { number: 1, state: 'merged', url: 'https://github.com/o/r/pull/1' },
      ],
      goal: undefined,
      hasActivePrompt: true,
    });
    await installScenario(page, scenario, baseURL);
    await page.goto('/e2e/navigation-rail-harness.html?narrow');
    await page.getByTestId('host-shell').evaluate((host) => {
      host.style.width = '200px';
    });
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    await expect(sidebar).toHaveAttribute('data-narrow', '');
    const row = sidebar
      .getByTestId('recent-sessions')
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Embedded narrow row with PR and goal metadata' })
      .locator('..');
    const previewPr = row.locator('button[data-web-shell-pr-badge]');
    await expect(previewPr).toBeVisible();
    await expect(previewPr).toHaveText('#52484 +1');
    await expect(previewPr).toHaveAttribute('aria-haspopup', 'dialog');
    await expect(row.getByTestId('session-goal-marker')).toBeVisible();
    await expect(row.locator('[class*="sessionGitIcon"]')).toBeHidden();
    const more = row.getByRole('button', { name: 'More actions', exact: true });
    const [rowBox, moreBox, sidebarBox] = await Promise.all([
      row.boundingBox(),
      more.boundingBox(),
      sidebar.boundingBox(),
    ]);
    if (!rowBox || !moreBox || !sidebarBox)
      throw new Error('The embedded Recent row is not laid out.');
    await testInfo.attach('embedded-layout', {
      body: JSON.stringify({ rowBox, moreBox, sidebarBox }),
      contentType: 'application/json',
    });
    expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(
      rowBox.x + rowBox.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(
      sidebarBox.x + sidebarBox.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    await more.tap();
    const sheet = page.locator('[data-web-shell-session-action-sheet]');
    await expect(
      sheet.getByRole('button', { name: 'Pin', exact: true }),
    ).toBeVisible();
    await closeMenuWithEscape(sheet);
    await expect(sheet).toHaveCount(0);
    const crowdedRow = sidebar
      .getByTestId('recent-sessions')
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Run' })
      .locator('..');
    const attention = crowdedRow.locator('[class*="sessionAttention"]');
    const goal = crowdedRow.getByTestId('session-goal-marker');
    const crowdedMore = crowdedRow.getByRole('button', {
      name: 'More actions',
      exact: true,
    });
    await expect(attention).toBeVisible();
    await expect(crowdedRow.locator('[class*="sessionLoading"]')).toHaveCount(
      0,
    );
    const scheduledMarker = crowdedRow.locator(
      '[data-web-shell-scheduled-task-session]',
    );
    const scheduledDot = crowdedRow.locator('[data-web-shell-session-running]');
    const scheduledTitle = crowdedRow.locator('[data-web-shell-session-title]');
    await expect(scheduledMarker).toBeVisible();
    await expect(scheduledDot).toBeVisible();
    await expect(scheduledMarker.locator('svg')).toHaveCSS('height', '14px');
    await expect(scheduledMarker.locator('svg')).toHaveAttribute(
      'aria-label',
      'Scheduled Tasks',
    );
    await crowdedRow.scrollIntoViewIfNeeded();
    const [scheduledBox, scheduledDotBox, scheduledTitleBox] =
      await Promise.all([
        scheduledMarker.boundingBox(),
        scheduledDot.boundingBox(),
        scheduledTitle.boundingBox(),
      ]);
    if (!scheduledBox || !scheduledDotBox || !scheduledTitleBox)
      throw new Error('The scheduled row is not laid out.');
    await testInfo.attach('embedded-scheduled-geometry', {
      body: JSON.stringify({
        scheduledBox,
        scheduledDotBox,
        scheduledTitleBox,
      }),
      contentType: 'application/json',
    });
    expect(scheduledBox.height).toBeCloseTo(20, 1);
    expect(scheduledDotBox.y + scheduledDotBox.height / 2).toBeCloseTo(
      scheduledTitleBox.y + scheduledTitleBox.height / 2,
      2,
    );
    const crowdedPr = crowdedRow.locator('button[data-web-shell-pr-badge]');
    await expect(crowdedPr).toHaveText('#52484 +1');
    const [goalBox, attentionBox, crowdedMoreBox, crowdedRowBox, crowdedPrBox] =
      await Promise.all([
        goal.boundingBox(),
        attention.boundingBox(),
        crowdedMore.boundingBox(),
        crowdedRow.boundingBox(),
        crowdedPr.boundingBox(),
      ]);
    if (
      !goalBox ||
      !attentionBox ||
      !crowdedMoreBox ||
      !crowdedRowBox ||
      !crowdedPrBox
    )
      throw new Error('The embedded crowded row is not laid out.');
    await testInfo.attach('embedded-crowded-layout', {
      body: JSON.stringify({
        goalBox,
        attentionBox,
        crowdedMoreBox,
        crowdedPrBox,
      }),
      contentType: 'application/json',
    });
    expectWrappedMetadataLayout(
      [scheduledBox, scheduledTitleBox, crowdedPrBox, goalBox, attentionBox],
      crowdedRowBox,
      crowdedMoreBox,
      'embedded-crowded-density',
      scheduledTitleBox,
    );
    // The capsule's right edge is clickable at its centre, not its corners.
    const position = {
      x: crowdedPrBox.width - 2,
      y: crowdedPrBox.height / 2,
    };
    const countHit = await crowdedPr.evaluate((button, position) => {
      const bounds = button.getBoundingClientRect();
      const point = { x: bounds.x + position.x, y: bounds.y + position.y };
      const target = document.elementFromPoint(point.x, point.y);
      return {
        point,
        isBadgeButton: target ? button.contains(target) : false,
        target: target
          ? {
              html: target.outerHTML.slice(0, 600),
              rect: target.getBoundingClientRect().toJSON(),
              pointerEvents: getComputedStyle(target).pointerEvents,
            }
          : null,
        button: {
          rect: bounds.toJSON(),
          pointerEvents: getComputedStyle(button).pointerEvents,
        },
        bodyPointerEvents: getComputedStyle(document.body).pointerEvents,
      };
    }, position);
    await testInfo.attach('embedded-pr-count-hit', {
      body: JSON.stringify(countHit),
      contentType: 'application/json',
    });
    expect(
      countHit.isBadgeButton,
      'the stacked PR count must remain a real badge button hit',
    ).toBe(true);
    await crowdedPr.click({ trial: true, position });
    await page.screenshot({
      path: testInfo.outputPath('embedded-200-crowded.png'),
      fullPage: true,
      animations: 'disabled',
    });
    await testInfo.attach('embedded-200-crowded', {
      path: testInfo.outputPath('embedded-200-crowded.png'),
      contentType: 'image/png',
    });
    await goal.click({ trial: true });
    await crowdedMore.tap();
    await expect(
      sheet.getByRole('button', { name: 'Pin', exact: true }),
    ).toBeVisible();
    await closeMenuWithEscape(sheet);
    await expect(sheet).toHaveCount(0);
    const continuationRow = sidebar
      .getByTestId('recent-sessions')
      .locator('[data-web-shell-session-title]')
      .filter({
        hasText: 'Embedded continuation row with PR and goal metadata',
      })
      .locator('..');
    const continuation = continuationRow.locator(
      '[class*="sessionContinuation"]',
    );
    await expect(continuation).toBeVisible();
    await expect(continuation).toHaveCSS('opacity', '1');
    await expect(
      continuationRow.locator('[data-web-shell-session-secondary-meta]'),
    ).toBeVisible();
    const continuationGoal = continuationRow.getByTestId('session-goal-marker');
    const continuationMore = continuationRow.getByRole('button', {
      name: 'More actions',
      exact: true,
    });
    const continuationPr = continuationRow.locator(
      'button[data-web-shell-pr-badge]',
    );
    await expect(continuationPr).toHaveText('#52484 +1');
    const [
      rowBounds,
      goalBounds,
      continuationBounds,
      moreBounds,
      titleBounds,
      prBounds,
    ] = await Promise.all([
      continuationRow.boundingBox(),
      continuationGoal.boundingBox(),
      continuation.boundingBox(),
      continuationMore.boundingBox(),
      continuationRow.locator('[data-web-shell-session-title]').boundingBox(),
      continuationPr.boundingBox(),
    ]);
    if (
      !rowBounds ||
      !goalBounds ||
      !continuationBounds ||
      !moreBounds ||
      !titleBounds ||
      !prBounds
    )
      throw new Error('The embedded continuation row is not laid out.');
    const actionBox = await continuationRow
      .locator('[class*="sessionActions"]')
      .boundingBox();
    if (!actionBox)
      throw new Error('The embedded action layer is not laid out.');
    await testInfo.attach('embedded-continuation-layout', {
      body: JSON.stringify({
        goalBounds,
        continuationBounds,
        moreBounds,
        titleBounds,
        prBounds,
        actionBox,
      }),
      contentType: 'application/json',
    });
    expect(actionBox.height).toBeCloseTo(moreBounds.height, 1);
    expectWrappedMetadataLayout(
      [titleBounds, prBounds, goalBounds, continuationBounds],
      rowBounds,
      moreBounds,
      'embedded-continuation-density',
      titleBounds,
    );
    await continuationGoal.click({ trial: true });
    await continuationMore.tap();
    await expect(
      sheet.getByRole('button', { name: 'Pin', exact: true }),
    ).toBeVisible();
    await closeMenuWithEscape(sheet);
    await expect(sheet).toHaveCount(0);
    await expect(continuationMore).toBeFocused();
    const recent = sidebar.getByTestId('recent-sessions');
    await expect(recent.locator('[data-web-shell-session-title]')).toHaveCount(
      5,
    );

    const loadingOnlyRow = recent
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: /^Loading only$/ })
      .locator('..');
    await expect(
      loadingOnlyRow.locator('[data-web-shell-session-running]'),
    ).toBeVisible();
    await expect(
      loadingOnlyRow.locator('[class*="sessionLoading"]'),
    ).toHaveCount(0);
    await expect(
      loadingOnlyRow.locator('[class*="sessionAttention"]'),
    ).toHaveCount(0);
    await expect(
      loadingOnlyRow.locator('[class*="sessionContinuation"]'),
    ).toHaveCount(0);
    await expect(
      loadingOnlyRow.locator('[data-web-shell-session-secondary-meta]'),
    ).toBeVisible();
    await expect(loadingOnlyRow).toHaveCSS('flex-wrap', 'wrap');
    await loadingOnlyRow.scrollIntoViewIfNeeded();
    const loneLoadingPr = loadingOnlyRow.locator(
      'button[data-web-shell-pr-badge]',
    );
    const loneLoadingGoal = loadingOnlyRow.getByTestId('session-goal-marker');
    await expect(loneLoadingPr).toHaveText('#52484 +1');
    await expect(loneLoadingGoal).toBeVisible();
    const [
      loadingOnlyBox,
      loadingOnlyTitle,
      loneLoadingPrBox,
      loneLoadingGoalBox,
      loneLoadingMoreBox,
    ] = await Promise.all([
      loadingOnlyRow.boundingBox(),
      loadingOnlyRow.locator('[data-web-shell-session-title]').boundingBox(),
      loneLoadingPr.boundingBox(),
      loneLoadingGoal.boundingBox(),
      loadingOnlyRow
        .getByRole('button', { name: 'More actions', exact: true })
        .boundingBox(),
    ]);
    if (
      !loadingOnlyBox ||
      !loadingOnlyTitle ||
      !loneLoadingPrBox ||
      !loneLoadingGoalBox ||
      !loneLoadingMoreBox
    )
      throw new Error('The loading-only row is not fully laid out.');
    expectWrappedMetadataLayout(
      [loadingOnlyTitle, loneLoadingPrBox, loneLoadingGoalBox],
      loadingOnlyBox,
      loneLoadingMoreBox,
      'embedded-loading-only-density',
      loadingOnlyTitle,
    );

    const statusOnlyTitle = recent
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Loading without PR or goal' });
    await expect(statusOnlyTitle).toHaveCount(0);
    await recent
      .getByRole('button', { name: 'Show 2 more', exact: true })
      .tap();
    await expect(recent.locator('[data-web-shell-session-title]')).toHaveCount(
      7,
    );
    const statusOnlyRow = statusOnlyTitle.locator('..');
    await expect(statusOnlyRow).toBeVisible();
    await expect(
      statusOnlyRow.locator('[data-web-shell-session-running]'),
    ).toBeVisible();
    await expect(
      statusOnlyRow.locator('[class*="sessionLoading"]'),
    ).toHaveCount(0);
    await expect(
      statusOnlyRow.locator('[class*="sessionAttention"]'),
    ).toHaveCount(0);
    await expect(
      statusOnlyRow.locator('[class*="sessionContinuation"]'),
    ).toHaveCount(0);
    await expect(
      statusOnlyRow.locator('[data-web-shell-pr-badge]'),
    ).toHaveCount(0);
    await expect(statusOnlyRow.getByTestId('session-goal-marker')).toHaveCount(
      0,
    );
    await expect(
      statusOnlyRow.locator('[class*="sessionMetaSlotReserved"]'),
    ).toHaveCount(0);
    await expect(statusOnlyRow).toHaveCSS('flex-wrap', 'nowrap');
    await statusOnlyRow.scrollIntoViewIfNeeded();
    const [statusOnlyBox, statusOnlyActions, statusOnlyMore] =
      await Promise.all([
        statusOnlyRow.boundingBox(),
        statusOnlyRow.locator('[class*="sessionActions"]').boundingBox(),
        statusOnlyRow
          .getByRole('button', { name: 'More actions', exact: true })
          .boundingBox(),
      ]);
    if (!statusOnlyBox || !statusOnlyActions || !statusOnlyMore)
      throw new Error('The status-only row is not laid out.');
    expect(statusOnlyActions.height).toBeCloseTo(statusOnlyBox.height - 4, 1);
    expect(statusOnlyActions.y).toBeCloseTo(statusOnlyBox.y + 2, 1);
    expect(statusOnlyMore.height).toBeCloseTo(26, 1);
    expect(statusOnlyMore.y + statusOnlyMore.height / 2).toBeCloseTo(
      statusOnlyBox.y + statusOnlyBox.height / 2,
      1,
    );

    await page.getByTestId('host-shell').evaluate((host) => {
      host.style.width = '280px';
    });
    await expect(sidebar).toHaveAttribute('data-narrow', '');
    await expect(sidebar).toHaveAttribute('data-ultra-narrow', '');
    const fitRow = sidebar
      .getByTestId('recent-sessions')
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: /^A$/ })
      .locator('..');
    const fitPr = fitRow.locator('button[data-web-shell-pr-badge]');
    await expect(fitPr).toHaveText('#1');
    await expect(fitRow.getByTestId('session-goal-marker')).toHaveCount(0);
    await expect(
      fitRow.locator('[data-web-shell-session-running]'),
    ).toBeVisible();
    await expect(fitRow.locator('[class*="sessionLoading"]')).toHaveCount(0);
    await expect(
      fitRow.locator('[data-web-shell-session-secondary-meta]'),
    ).toBeVisible();
    const fitMore = fitRow.getByRole('button', {
      name: 'More actions',
      exact: true,
    });
    await fitRow.scrollIntoViewIfNeeded();
    const [fitRowBox, fitTitleBox, fitPrBox, fitMoreBox, fitActionBox] =
      await Promise.all([
        fitRow.boundingBox(),
        fitRow.locator('[data-web-shell-session-title]').boundingBox(),
        fitPr.boundingBox(),
        fitMore.boundingBox(),
        fitRow.locator('[class*="sessionActions"]').boundingBox(),
      ]);
    if (!fitRowBox || !fitTitleBox || !fitPrBox || !fitMoreBox || !fitActionBox)
      throw new Error('The two-line marked row is not fully laid out.');
    expect(fitPrBox.y).toBeGreaterThanOrEqual(
      fitTitleBox.y + fitTitleBox.height - BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expectWrappedMetadataLayout(
      [fitTitleBox, fitPrBox],
      fitRowBox,
      fitMoreBox,
      'embedded-280-two-line',
      fitTitleBox,
    );
    expect(fitMoreBox.height).toBeCloseTo(26, 1);
    expect(fitActionBox.y + fitActionBox.height).toBeLessThanOrEqual(
      fitRowBox.y + fitRowBox.height + BROWSER_LAYOUT_TOLERANCE_PX,
    );
  } finally {
    await context.close();
  }
});

test('Recent touch rows keep actions reachable and preserve pointer focus @smoke', async ({
  browser,
}, testInfo) => {
  // This spec walks every dense row through tap, sheet, Escape and re-open
  // cycles; measured at ~120s locally, above the 60s default.
  test.setTimeout(180_000);
  const baseURL = resolveBaseURL(testInfo);
  const context = await browser.newContext({
    ...devices['iPhone 13'],
    viewport: { width: 240, height: 700 },
    baseURL,
    reducedMotion: 'reduce',
  });
  try {
    const page = await context.newPage();
    const scenario = createSessionListDensityScenario();
    scenario.capabilities.features.push('workspace_qualified_rest_core');
    scenario.sessions.push({
      sessionId: 'recent-density',
      workspaceCwd: scenario.workspaceCwd,
      createdAt: '2026-07-03T00:00:00.000Z',
      updatedAt: '2026-07-03T00:00:00.000Z',
      displayName: 'Recent narrow row with PR and goal metadata',
      clientCount: 0,
      hasActivePrompt: false,
      prs: [
        {
          number: 9517,
          state: 'merged',
          url: 'https://github.com/o/r/pull/9517',
        },
        {
          number: 52484,
          state: 'closed',
          url: 'https://github.com/o/r/pull/52484',
        },
      ],
      goal: {
        status: 'active',
        objective: 'Verify small drawer interactions',
        updatedAt: '2026-07-03T00:00:00.000Z',
      },
      branch: { name: 'feature/density', baseBranch: 'main' },
    });
    const statusRows = [
      {
        sessionId: 'recent-running-density',
        displayName: 'Recent running row with PR and goal metadata',
        statusClass: 'sessionLoading',
        state: { hasActivePrompt: true },
      },
      {
        sessionId: 'recent-crowded-density',
        displayName: 'Recent crowded row with PR and goal metadata',
        statusClass: 'sessionAttention',
        state: {
          hasActivePrompt: true,
          isWaitingForUserQuestion: true,
          isWaitingForPermission: false,
        },
      },
      {
        sessionId: 'recent-approval-density',
        displayName: 'Recent approval row with PR and goal metadata',
        statusClass: 'sessionAttention',
        state: {
          hasActivePrompt: true,
          isWaitingForUserQuestion: false,
          isWaitingForPermission: true,
        },
      },
      {
        sessionId: 'recent-continuation-density',
        displayName: 'Recent continuation row with PR and goal metadata',
        statusClass: 'sessionContinuation',
        state: {
          hasActivePrompt: false,
          needsContinuation: true,
          isWaitingForUserQuestion: false,
          isWaitingForPermission: false,
        },
      },
    ] as const;
    for (const metadata of statusRows) {
      scenario.sessions.push({
        ...scenario.sessions.at(-1)!,
        ...metadata.state,
        sessionId: metadata.sessionId,
        displayName: metadata.displayName,
      });
    }
    const daemon = await installScenario(page, scenario, baseURL);
    await gotoSession(page, scenario, daemon, 'dark');
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    const sidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    await expect(sidebar).toBeVisible();
    const recent = sidebar.getByTestId('recent-sessions');
    await expect(recent).toBeVisible();
    await recent
      .getByRole('button', { name: 'Show 1 more', exact: true })
      .click();
    const row = recent
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Recent narrow row with PR and goal metadata' })
      .locator('..');
    await expect(row).toHaveCount(1);
    const more = row.getByRole('button', {
      name: 'More actions',
      exact: true,
    });
    await expect(more).toBeVisible();
    await expect(
      row.getByRole('button', { name: 'Pin', exact: true }),
    ).toHaveCount(0);
    await expect(
      row.getByRole('button', { name: 'Archive', exact: true }),
    ).toHaveCount(0);
    await expect(row.locator('[class*="sessionMetaSlot"]')).toHaveAttribute(
      'style',
      /--session-actions-width:\s*26px/,
    );
    await expect(row.locator('[class*="sessionActions"]')).toHaveCSS(
      'opacity',
      '1',
    );
    await expect(row.locator('[class*="sessionActions"]')).toHaveCSS(
      'pointer-events',
      'auto',
    );
    await expect(row.locator('[class*="sessionGitIcon"]')).toBeHidden();
    await expect(row.locator('button[data-web-shell-pr-badge]')).toBeVisible();
    await expect(row.getByTestId('session-goal-marker')).toBeVisible();
    const runningRow = recent
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Recent running row with PR and goal metadata' })
      .locator('..');
    const runningGoal = runningRow.getByTestId('session-goal-marker');
    const runningSpinner = runningRow.locator('[class*="sessionLoading"]');
    const runningDot = runningRow.locator('[data-web-shell-session-running]');
    await expect(runningGoal).toBeVisible();
    await expect(runningSpinner).toHaveCount(0);
    await expect(runningDot).toBeVisible();
    await row.scrollIntoViewIfNeeded();
    await runningRow.scrollIntoViewIfNeeded();
    const [
      buttonBox,
      sidebarBox,
      actionBox,
      rowBox,
      runningRowBox,
      runningTitleBox,
      runningStatusSlotBox,
      runningMore,
    ] = await Promise.all([
      more.boundingBox(),
      sidebar.boundingBox(),
      row.locator('[class*="sessionActions"]').boundingBox(),
      row.boundingBox(),
      runningRow.boundingBox(),
      runningRow.locator('[data-web-shell-session-title]').boundingBox(),
      runningRow.locator('[class*="sessionStatusSlot"]').boundingBox(),
      runningRow
        .getByRole('button', { name: 'More actions', exact: true })
        .boundingBox(),
    ]);
    if (
      !buttonBox ||
      !sidebarBox ||
      !actionBox ||
      !rowBox ||
      !runningRowBox ||
      !runningTitleBox ||
      !runningStatusSlotBox ||
      !runningMore
    )
      throw new Error('The Recent row geometry is not laid out.');
    await testInfo.attach('narrow-recent-geometry', {
      body: JSON.stringify({ buttonBox, rowBox, sidebarBox }, null, 2),
      contentType: 'application/json',
    });
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
      rowBox.x + rowBox.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
      sidebarBox.x + sidebarBox.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    const rowTitleBox = await row
      .locator('[data-web-shell-session-title]')
      .boundingBox();
    if (!rowTitleBox) throw new Error('The Recent row title is not laid out.');
    expect(buttonBox.y + buttonBox.height / 2).toBeCloseTo(
      rowTitleBox.y + rowTitleBox.height / 2,
      1,
    );
    expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(
      runningRowBox.y + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(actionBox.y + actionBox.height).toBeLessThanOrEqual(
      runningRowBox.y + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    expect(
      runningStatusSlotBox.y + runningStatusSlotBox.height / 2,
    ).toBeCloseTo(runningTitleBox.y + runningTitleBox.height / 2, 1);
    const [runningGoalBox, runningDotBox] = await Promise.all([
      runningGoal.boundingBox(),
      runningDot.boundingBox(),
    ]);
    if (!runningGoalBox || !runningDotBox)
      throw new Error('The running Recent row is not laid out.');
    expect(runningMore.x + runningMore.width).toBeLessThanOrEqual(
      runningRowBox.x + runningRowBox.width + BROWSER_LAYOUT_TOLERANCE_PX,
    );
    await testInfo.attach('narrow-running-recent-geometry', {
      body: JSON.stringify({
        runningRowBox,
        runningGoalBox,
        runningMore,
        runningDotBox,
      }),
      contentType: 'application/json',
    });
    expect(
      rectanglesAreDisjoint(
        runningDotBox,
        runningGoalBox,
        BROWSER_LAYOUT_TOLERANCE_PX,
      ),
      'running indicator and goal must not overlap in either dimension',
    ).toBe(true);
    await runningGoal.click({ trial: true });
    for (const metadata of statusRows) {
      const candidateRow = recent
        .locator('[data-web-shell-session-title]')
        .filter({ hasText: metadata.displayName })
        .locator('..');
      const pr = candidateRow.locator('button[data-web-shell-pr-badge]');
      const goal = candidateRow.getByTestId('session-goal-marker');
      // Every dense row merges its running indicator into the left slot, so the
      // right spinner must be gone on all of them — and a running row must still
      // carry the left dot, or the merge silently dropped the state entirely.
      await expect(
        candidateRow.locator('[class*="sessionLoading"]'),
      ).toHaveCount(0);
      if (metadata.state.hasActivePrompt) {
        await expect(
          candidateRow.locator('[data-web-shell-session-running]'),
        ).toBeVisible();
      } else {
        await expect(
          candidateRow.locator('[data-web-shell-session-running]'),
        ).toHaveCount(0);
      }
      if (metadata.statusClass !== 'sessionLoading') {
        const status = candidateRow.locator(
          `[class*="${metadata.statusClass}"]`,
        );
        await expect(status).toBeVisible();
      }
      const statuses = candidateRow.locator(
        '[class*="sessionAttention"], [class*="sessionContinuation"]',
      );
      const expectedStatusCount =
        metadata.statusClass === 'sessionLoading' ? 0 : 1;
      await expect(statuses).toHaveCount(expectedStatusCount);
      for (const marker of await statuses.all()) {
        await expect(marker).toBeVisible();
        await expect(marker).toHaveCSS('opacity', '1');
      }
      await expect(pr).toHaveText(/#52484 \+1/);
      await expect(pr).toHaveAttribute('aria-label', /2 total.*Closed/);
      await expect(pr).toHaveAttribute('aria-haspopup', 'dialog');
      await expect(goal).toBeVisible();
      await expect(
        candidateRow.locator('[data-web-shell-session-secondary-meta]'),
      ).toBeVisible();
      const candidateMore = candidateRow.getByRole('button', {
        name: 'More actions',
        exact: true,
      });
      await candidateRow.scrollIntoViewIfNeeded();
      const [rowBox, titleBox, prBox, goalBox, moreBox] = await Promise.all([
        candidateRow.boundingBox(),
        candidateRow.locator('[data-web-shell-session-title]').boundingBox(),
        pr.boundingBox(),
        goal.boundingBox(),
        candidateMore.boundingBox(),
      ]);
      if (!rowBox || !titleBox || !prBox || !goalBox || !moreBox)
        throw new Error(`${metadata.sessionId} is not laid out.`);
      const statusBoxes: NonNullable<typeof prBox>[] = [];
      for (const marker of await statuses.all()) {
        const markerBox = await marker.boundingBox();
        if (!markerBox)
          throw new Error(`${metadata.sessionId} has an unlaid status marker.`);
        statusBoxes.push(markerBox);
      }
      await testInfo.attach(`crowded-${metadata.sessionId}`, {
        body: JSON.stringify({
          rowBox,
          titleBox,
          prBox,
          goalBox,
          statusBoxes,
          moreBox,
        }),
        contentType: 'application/json',
      });
      const metadataBoxes = [titleBox, prBox, goalBox, ...statusBoxes] as const;
      expectWrappedMetadataLayout(
        metadataBoxes,
        rowBox,
        moreBox,
        metadata.sessionId,
        titleBox,
      );
      const actionBox = await candidateRow
        .locator('[class*="sessionActions"]')
        .boundingBox();
      if (!actionBox) throw new Error('The action layer is not laid out.');
      expect(actionBox.height).toBeCloseTo(moreBox.height, 1);
      const secondLineBox = statusBoxes[0] ?? prBox;
      const point = {
        x: rowBox.x + rowBox.width - 4,
        y: secondLineBox.y + secondLineBox.height / 2,
      };
      expect(point.y).toBeGreaterThan(moreBox.y + moreBox.height);
      const hitBeforeTap = await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        return {
          tag: target?.tagName,
          className: target?.getAttribute('class'),
          insideActions: Boolean(target?.closest('[class*="sessionActions"]')),
          insideMore: Boolean(
            target?.closest('button[aria-label="More actions"]'),
          ),
        };
      }, point);
      await testInfo.attach(`crowded-${metadata.sessionId}-hit-check`, {
        body: JSON.stringify({
          point,
          actionBox,
          moreBox,
          hitBeforeTap,
        }),
        contentType: 'application/json',
      });
      expect(hitBeforeTap.insideActions).toBe(false);
      expect(hitBeforeTap.insideMore).toBe(false);
      await page.mouse.click(point.x, point.y);

      await expect(
        page.getByRole('dialog', { name: 'Workspace sidebar' }),
      ).toHaveCount(0);
      expect(page.url()).toMatch(
        new RegExp(`/session/${metadata.sessionId}(?:[?#]|$)`),
      );
      await page.getByRole('button', { name: 'Toggle menu' }).tap();
      await expect(sidebar).toBeVisible();
      const showMore = recent.getByRole('button', {
        name: 'Show 1 more',
        exact: true,
      });
      if (await showMore.isVisible()) await showMore.tap();
      await goal.click({ trial: true });
      await pr.click({ trial: true });
      // Trial clicks leave the synthetic mouse over the PR badge; move off it
      // and pump pointermove until Radix's hoverable tooltip grace-area
      // listener closes any opened tooltip so it cannot cover More actions or
      // force a Playwright retry scroll that shifts the sidebar body.
      let clearHoverAttempts = 0;
      await page.mouse.move(0, 0);
      await expect
        .poll(async () => {
          const count = await page
            .locator('[data-web-shell-pr-badge-tooltip]')
            .count();
          if (count > 0) {
            clearHoverAttempts += 1;
            if (clearHoverAttempts % 2 === 0) {
              await pr.dispatchEvent('pointerleave', {
                clientX: 240,
                clientY: 700,
              });
            }
            await page.mouse.move(clearHoverAttempts % 2, 0);
          }
          return count;
        })
        .toBe(0);
      await candidateMore.tap();
      const sheet = page.locator('[data-web-shell-session-action-sheet]');
      await expect(
        sheet.getByRole('button', { name: 'Pin', exact: true }),
      ).toBeVisible();
      expect(
        await sheet.evaluate((element) => {
          const sheetStyle = getComputedStyle(element);
          const overlay = document.querySelector('[data-vaul-overlay]');
          const overlayStyle = overlay ? getComputedStyle(overlay) : null;
          return {
            sheetAnimation: sheetStyle.animationName,
            sheetDuration: sheetStyle.animationDuration,
            sheetTransition: sheetStyle.transitionDuration,
            overlayAnimation: overlayStyle?.animationName ?? null,
            overlayDuration: overlayStyle?.animationDuration ?? null,
            overlayTransition: overlayStyle?.transitionDuration ?? null,
          };
        }),
      ).toEqual({
        sheetAnimation: 'none',
        sheetDuration: '0s',
        sheetTransition: '0s',
        overlayAnimation: 'none',
        overlayDuration: '0s',
        overlayTransition: '0s',
      });
      await closeMenuWithEscape(sheet);
      await expect(sheet).toHaveCount(0);
      await expect(candidateMore).toBeFocused();
      await candidateRow.scrollIntoViewIfNeeded();
      const [currentTitleBox, currentMoreBox] = await Promise.all([
        candidateRow.locator('[data-web-shell-session-title]').boundingBox(),
        candidateMore.boundingBox(),
      ]);
      if (!currentTitleBox || !currentMoreBox)
        throw new Error(
          `${metadata.sessionId} is not laid out after closing the action sheet.`,
        );
      const titlePoint = {
        x: currentTitleBox.x + currentTitleBox.width - 2,
        y: currentTitleBox.y + currentTitleBox.height / 2,
      };
      expect(titlePoint.x).toBeLessThan(currentMoreBox.x);
      const titleHit = await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        return {
          insideTitle: Boolean(
            target?.closest('[data-web-shell-session-title]'),
          ),
          insideActions: Boolean(target?.closest('[class*="sessionActions"]')),
          insideMore: Boolean(
            target?.closest('button[aria-label="More actions"]'),
          ),
        };
      }, titlePoint);
      await testInfo.attach(`crowded-${metadata.sessionId}-title-hit-check`, {
        body: JSON.stringify({
          titlePoint,
          titleBox: currentTitleBox,
          moreBox: currentMoreBox,
          titleHit,
        }),
        contentType: 'application/json',
      });
      expect(titleHit.insideTitle).toBe(true);
      expect(titleHit.insideActions).toBe(false);
      expect(titleHit.insideMore).toBe(false);
      await page.mouse.click(titlePoint.x, titlePoint.y);
      await expect(
        page.getByRole('dialog', { name: 'Workspace sidebar' }),
      ).toHaveCount(0);
      expect(page.url()).toMatch(
        new RegExp(`/session/${metadata.sessionId}(?:[?#]|$)`),
      );
      await page.getByRole('button', { name: 'Toggle menu' }).tap();
      await expect(sidebar).toBeVisible();
      if (await showMore.isVisible()) await showMore.tap();
    }
    await more.tap();
    const sheet = page.locator('[data-web-shell-session-action-sheet]');
    await expect(
      sheet.getByRole('button', { name: 'Pin', exact: true }),
    ).toBeVisible();
    await expect(
      sheet.getByRole('button', { name: 'Archive', exact: true }),
    ).toBeEnabled();
    await closeMenuWithEscape(sheet);
    await expect(sheet).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 700 });
    await expect(
      page.getByRole('dialog', { name: 'Workspace sidebar' }),
    ).toHaveCount(0);
    const expandedSidebar = page.getByRole('complementary', {
      name: 'Workspace sidebar',
    });
    const expandedMore = expandedSidebar
      .getByTestId('recent-sessions')
      .locator('[data-web-shell-session-title]')
      .filter({ hasText: 'Recent narrow row with PR and goal metadata' })
      .locator('..')
      .getByRole('button', { name: 'More actions', exact: true });
    const baselinePointerEvents = await page.evaluate(
      () => document.body.style.pointerEvents,
    );
    await expandedMore.tap();
    await expect(sheet).toBeVisible();
    const outsideMenu = { x: 1000, y: 400 };
    await testInfo.attach('recent-menu-outside-hit', {
      body: JSON.stringify(
        await page.evaluate(({ x, y }) => {
          const target = document.elementFromPoint(x, y);
          return {
            tag: target?.tagName,
            role: target?.getAttribute('role'),
            bodyPointerEvents: document.body.style.pointerEvents,
          };
        }, outsideMenu),
      ),
      contentType: 'application/json',
    });
    await page.mouse.click(outsideMenu.x, outsideMenu.y);
    await expect(sheet).toHaveCount(0);
    await expect(expandedSidebar).toBeVisible();
    await expect(expandedMore).not.toBeFocused();
    await expect
      .poll(() => page.evaluate(() => document.body.style.pointerEvents))
      .toBe(baselinePointerEvents);
  } finally {
    await context.close();
  }
});
