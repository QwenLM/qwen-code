import { expect, test, type Locator } from './utils/test';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import {
  createPrAttentionActivity,
  createPrBinding,
  createSessionListDensityScenario,
  getCompactPrRowContentWidth,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
import { openRecentActivity } from './utils/sidebar';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

test('Desktop double-click on a plain session title starts Rename @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const title = sidebar
    .locator('[data-web-shell-session-title]')
    .filter({ hasText: LONG_SESSION_TITLE });
  await expect(title).toHaveCount(1);
  await expect(title).toHaveCSS('flex-shrink', '1');
  const titleBox = await title.boundingBox();
  if (!titleBox) throw new Error('The desktop session title is not laid out.');
  expect(titleBox.width).toBeGreaterThan(120);
  const actionLayer = title
    .locator('..')
    .locator('div[class*="sessionActions"]');
  await expect(actionLayer).toHaveCSS('opacity', '0');
  await expect(actionLayer).toHaveCSS('pointer-events', 'none');
  await title.hover();
  await expect(actionLayer).toHaveCSS('opacity', '1');
  await expect(actionLayer).toHaveCSS('pointer-events', 'auto');
  const rename = sidebar.getByRole('textbox', { name: /^Rename:/ });
  await expect(rename).toHaveCount(0);
  await title.dblclick();
  await expect(rename).toBeVisible();
  await expect(rename).toHaveValue(LONG_SESSION_TITLE);
});

test('sidebar session drag appends a reference and waits for explicit send', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario();
  const { workspaceCwd: cwd, sessionId, displayName } = scenario;
  const sourceId = '615bc15c-be86-4b1a-9ceb-efebbdaffbaa';
  scenario.capabilities.features.push(
    'session_references',
    'workspace_qualified_rest_core',
  );
  scenario.capabilities.workspaces = [
    { id: 'primary', cwd, trusted: true, primary: true },
  ];
  scenario.sessions = [sessionId, sourceId].map((id) => ({
    sessionId: id,
    workspaceCwd: cwd,
    displayName: id === sessionId ? displayName : 'Prior research',
    lastUserPromptAt: '2026-07-03T00:00:00.000Z',
  }));
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const recent = await openRecentActivity(page);
  await editor.fill('Continue from');
  await recent.getByText(displayName).dragTo(editor);
  await expect(editor).toHaveText('Continue from');
  const source = recent.getByText('Prior research');
  const remove = editor.getByRole('button', { name: 'Remove Prior research' });
  await source.dragTo(editor);
  await remove.click();
  expect(await editor.textContent()).toBe('Continue from');
  await source.dragTo(editor);
  await expect(remove).toBeVisible();
  expect(daemon.promptRequests()).toHaveLength(0);
  await editor.press('Enter');
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const reference = `@session:${sourceId}`;
  expect(daemon.promptRequests()[0].body).toMatchObject({
    prompt: [{ type: 'text', text: `Continue from ${reference}` }],
    _meta: { inputAnnotations: [{ reference: { id: reference } }] },
  });
});

test('Narrow drawers preserve fine-pointer width and use 85 percent only for touch', async ({
  page,
  context,
}, testInfo) => {
  const scenario = createSessionListDensityScenario();
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await page.setViewportSize({ width: 400, height: 700 });
  await gotoSession(page, scenario, daemon, 'dark');
  const client = await context.newCDPSession(page);
  const media = async (coarse: boolean) => {
    await client.send('Emulation.setTouchEmulationEnabled', {
      enabled: coarse,
      ...(coarse ? { maxTouchPoints: 1 } : {}),
    });
    await expect
      .poll(() =>
        page.evaluate(
          (query) => matchMedia(query).matches,
          TOUCH_COMPOSER_QUERY,
        ),
      )
      .toBe(coarse);
  };
  await media(false);
  await page.getByRole('button', { name: 'Toggle menu' }).click();
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  await expect(sidebar).toBeVisible();
  const measure = () =>
    sidebar.evaluate((element) => ({
      sidebar: element.getBoundingClientRect().width,
      drawer: element.parentElement!.getBoundingClientRect().width,
    }));
  const fine = await measure();
  expect(fine.sidebar).toBeCloseTo(
    Math.min(Math.max(fine.drawer * 0.7, 220), 420),
    0,
  );
  await media(true);
  await expect
    .poll(async () => Math.round((await measure()).sidebar))
    .toBe(340);
  await media(false);
  await expect.poll(async () => (await measure()).sidebar).toBe(fine.sidebar);
});

function createDetailedBackgroundScenario() {
  const workspaceCwd = '/tmp/qwen-web-shell-bg-row-layout';
  const now = '2026-12-14T00:00:00.000Z';
  const parent = {
    sessionId: 'bg-layout-parent',
    workspaceCwd,
    createdAt: now,
    updatedAt: now,
    recencyAt: now,
    displayName: 'Background parent',
    clientCount: 1,
    hasActivePrompt: false,
    hasRunningBackgroundTasks: true,
    activeWorkState: 'active' as const,
  };
  const child = {
    sessionId: 'bg-layout-child',
    workspaceCwd,
    createdAt: now,
    updatedAt: now,
    recencyAt: now,
    displayName: 'Child session',
    clientCount: 0,
    hasActivePrompt: false,
    parentSessionId: 'bg-layout-parent',
  };
  return createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: parent.sessionId,
    displayName: parent.displayName,
    sessions: [parent, child],
  });
}

function createCompactBackgroundPrScenario() {
  const scenario = createDetailedBackgroundScenario();
  const session = scenario.sessions[0]!;
  scenario.sessions = [session];
  session.displayName = LONG_SESSION_TITLE;
  session.prs = [createPrBinding(23377, createPrAttentionActivity())];
  return scenario;
}

async function expectBackgroundPrSpacing(
  container: Locator,
  direction: 'ltr' | 'rtl',
  extra: number,
) {
  const badge = container.locator(
    '[data-web-shell-session-background-tag] + [data-web-shell-pr-badge]',
  );
  const signals = badge.locator('[data-web-shell-pr-attention]');
  await expect(signals).toBeVisible();
  await expect(signals).toHaveCSS('padding-inline-start', `${3 + extra}px`);
  await expect
    .poll(() =>
      badge.evaluate((el, dir) => {
        const tag = el.previousElementSibling!.getBoundingClientRect();
        const pr = el.getBoundingClientRect();
        return dir === 'ltr' ? pr.left - tag.right : tag.left - pr.right;
      }, direction),
    )
    .toBeCloseTo((direction === 'ltr' ? 4 : 8) + extra);
}

test('compact background row separates the PR and its signals only when space permits', async ({
  page,
}, testInfo) => {
  const scenario = createCompactBackgroundPrScenario();
  scenario.sessions.push({
    sessionId: 'pr-only',
    workspaceCwd: scenario.workspaceCwd,
    displayName: 'PR only',
    prs: scenario.sessions[0]!.prs,
  });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const prOnly = sidebar
    .locator('[role="button"]')
    .filter({ hasText: 'PR only' })
    .locator('[data-web-shell-pr-badge]');
  for (const direction of ['ltr', 'rtl'] as const) {
    await sidebar.evaluate((el, dir) => el.setAttribute('dir', dir), direction);
    for (const [width, extra] of [
      [360, 2],
      [321, 1],
      [320, 0],
      [260, 0],
    ] as const) {
      await sidebar.evaluate((el, px) => {
        el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
      }, width);
      await expect(sidebar).toHaveCSS('width', `${width}px`);
      await expectBackgroundPrSpacing(sidebar, direction, extra);
      await expect(prOnly).toHaveCSS(
        'margin-inline-start',
        direction === 'ltr' ? '2px' : '6px',
      );
      await expect(prOnly.locator('[data-web-shell-pr-attention]')).toHaveCSS(
        'padding-inline-start',
        '3px',
      );
    }
  }
});

test('compact PR rows keep the title and menu inside the sidebar @smoke', async ({
  page,
}, testInfo) => {
  const scenario = createCompactBackgroundPrScenario();
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: 'background-only',
    displayName: 'Background only',
    prs: [],
  });
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const titles = sidebar.locator('[data-web-shell-session-title]');
  const title = titles.filter({ hasText: LONG_SESSION_TITLE });
  const control = titles.filter({ hasText: 'Background only' }).locator('..');
  const row = title.locator('..');
  const cluster = row.locator('[class*="compactPrMarkers"]');
  const more = row.getByRole('button', { name: 'More actions' });
  const pr = row.locator('[data-web-shell-pr-badge]');
  await page.evaluate(() => document.fonts.ready);
  const modes = [
    [260, 'wrapped'],
    [300, 'wrapped'],
    [360, 'inline'],
    [420, 'inline'],
  ] as const;
  for (const direction of ['ltr', 'rtl'] as const) {
    await sidebar.evaluate((el, dir) => el.setAttribute('dir', dir), direction);
    for (const [width, expectedMode] of modes) {
      await page.mouse.move(0, 0);
      await sidebar.evaluate((el, px) => {
        el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
      }, width);
      await expect(sidebar).toHaveCSS('width', `${width}px`);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
          }),
      );
      await expect(control).toHaveCSS('height', '34px');
      const rowContentWidth = await getCompactPrRowContentWidth(row);
      await expect(cluster).toHaveAttribute(
        'data-compact-pr-mode',
        expectedMode,
      );
      if (expectedMode === 'wrapped') {
        const clusterBox = await cluster.boundingBox();
        const titleBox = await title.boundingBox();
        expect(clusterBox).toBeTruthy();
        expect(titleBox).toBeTruthy();
        expect(clusterBox!.y).toBeGreaterThan(
          titleBox!.y + titleBox!.height - 1,
        );
        expect((await row.boundingBox())!.height).toBeGreaterThan(34);
      } else {
        await expect(row).toHaveCSS('height', '34px');
      }
      for (const hover of [false, true]) {
        if (hover) await title.hover();
        expect((await title.boundingBox())!.width).toBeGreaterThanOrEqual(48);
        expect(
          await row.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBe(0);
        if (expectedMode === 'inline') {
          await expect(row).toHaveCSS('height', '34px');
        }
        await expect(pr.locator(':scope > svg')).toBeVisible({
          visible: rowContentWidth > 244,
        });
      }
      await expect(row.locator('div[class*="sessionActions"]')).toHaveCSS(
        'opacity',
        '1',
      );
      await more.click({ trial: true });
      await pr.click({ trial: true });
    }
  }
});

test('collapsed session switcher preserves compact background PR spacing', async ({
  page,
}, testInfo) => {
  await installScenario(
    page,
    createCompactBackgroundPrScenario(),
    resolveBaseURL(testInfo),
  );
  await page.goto('/e2e/navigation-rail-harness.html?single&light');
  await page.getByRole('button', { name: 'Collapse', exact: true }).click();
  await page.locator('[data-web-shell-collapsed-session-trigger]').hover();
  const switcher = page.locator('[data-web-shell-collapsed-session-switcher]');
  await expect(switcher).toHaveCSS('width', '300px');
  for (const direction of ['ltr', 'rtl'] as const) {
    await switcher.evaluate(
      (el, dir) => el.setAttribute('dir', dir),
      direction,
    );
    await expectBackgroundPrSpacing(switcher, direction, 0);
  }
});

async function expectDetailedBackgroundRowLayout(
  page: import('@playwright/test').Page,
  minHeight: number,
  maxHeight: number,
  mobile = false,
) {
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const parentRow = sidebar.locator('[role="button"]').filter({
    has: page.locator('[data-web-shell-session-title]', {
      hasText: 'Background parent',
    }),
  });
  await expect(parentRow).toHaveCount(1);
  await expect(
    parentRow.locator('[data-web-shell-session-tree-count]'),
  ).toBeVisible();
  const bgTag = parentRow.locator(
    '[data-web-shell-session-background-tag="background-only"]',
  );
  if (mobile) {
    await expect(bgTag).toHaveCount(0);
    await expect(
      parentRow.locator('[data-web-shell-session-status-icon="background"]'),
    ).toBeVisible();
  } else {
    await expect(bgTag).toBeVisible();
  }
  const rowBox = await parentRow.boundingBox();
  const metaBox = await parentRow
    .locator('[class*="sessionMetaSlot"]')
    .first()
    .boundingBox();
  const trailingBox = await (
    mobile ? parentRow.locator('[data-web-shell-session-tree-count]') : bgTag
  ).boundingBox();
  const secondaryBox = await parentRow
    .locator('[class*="sessionSecondaryMeta"]')
    .first()
    .boundingBox();
  if (!rowBox || !metaBox || !trailingBox || !secondaryBox) {
    throw new Error('Detailed background row is not laid out.');
  }
  // The background tag must share the existing two tracks instead of pushing
  // the meta slot into an implicit third row.
  const gridTracks = await parentRow.evaluate((element) =>
    getComputedStyle(element)
      .gridTemplateRows.split(' ')
      .filter((track) => track.length > 0),
  );
  expect(gridTracks).toHaveLength(2);
  expect(rowBox.height).toBeGreaterThan(minHeight);
  expect(rowBox.height).toBeLessThan(maxHeight);
  // The meta slot may span both tracks and center vertically (action sheet),
  // but it must start inside the first track rather than being demoted below
  // the background tag's row.
  expect(metaBox.y - rowBox.y).toBeLessThan(parseFloat(gridTracks[0]!));
  expect(secondaryBox.x + secondaryBox.width).toBeGreaterThanOrEqual(
    trailingBox.x + trailingBox.width - 1,
  );
}

test('Detailed background-only row keeps its two-line height when a tree toggle shares the title line', async ({
  page,
}, testInfo) => {
  const scenario = createDetailedBackgroundScenario();
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await page.addInitScript(() => {
    window.localStorage.setItem('web-shell:session-layout', 'detailed');
  });
  await gotoSession(page, scenario, daemon, 'dark');
  await expectDetailedBackgroundRowLayout(page, 44, 52);
});

test('Action-sheet detailed background-only row keeps its two-line height with a tree toggle', async ({
  browser,
}, testInfo) => {
  const scenario = createDetailedBackgroundScenario();
  const baseURL = resolveBaseURL(testInfo);
  const context = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  try {
    const daemon = await installScenario(page, scenario, baseURL);
    await page.addInitScript(() => {
      window.localStorage.setItem('web-shell:session-layout', 'detailed');
    });
    await gotoSession(page, scenario, daemon, 'dark');
    await page.getByRole('button', { name: 'Toggle menu' }).click();
    // main grows the first track to --sidebar-touch-target (40px) plus the
    // 28px secondary line, so the two-line row measures 68px here.
    await expectDetailedBackgroundRowLayout(page, 60, 76, true);
  } finally {
    await context.close();
  }
});
