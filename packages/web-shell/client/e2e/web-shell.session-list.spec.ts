import { expect, test } from './utils/test';
import { TOUCH_COMPOSER_QUERY } from '../hooks/useIsTouchComposer';
import {
  createSessionListDensityScenario,
  LONG_SESSION_TITLE,
} from './utils/sessionListDensityFixture';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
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
  const recent = page.getByTestId('recent-sessions');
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

test('compact background row separates the PR and its signals only when space permits', async ({
  page,
}, testInfo) => {
  const scenario = createDetailedBackgroundScenario();
  scenario.sessions = [scenario.sessions[0]!];
  const session = scenario.sessions[0]!;
  session.displayName = LONG_SESSION_TITLE;
  session.prs = [
    {
      number: 23377,
      url: 'https://github.com/QwenLM/qwen-code/pull/23377',
      state: 'open',
      activity: {
        observedAt: new Date().toISOString(),
        checks: 'failing',
        failingChecks: ['CI'],
        reviewDecision: 'changes_requested',
      },
    },
  ];
  const daemon = await installScenario(
    page,
    scenario,
    resolveBaseURL(testInfo),
  );
  await gotoSession(page, scenario, daemon, 'dark');
  const sidebar = page.getByRole('complementary', {
    name: 'Workspace sidebar',
  });
  const tag = sidebar.locator('[data-web-shell-session-background-tag]');
  const badge = sidebar.locator('[data-web-shell-pr-badge]');
  const signals = badge.locator('[data-web-shell-pr-attention]');
  await expect(signals).toBeVisible();
  const expectSpacing = async (direction: 'ltr' | 'rtl', width: number) => {
    await sidebar.evaluate((el, px) => {
      el.style.setProperty('--web-shell-sidebar-width', `${px}px`);
    }, width);
    await expect(sidebar).toHaveCSS('width', `${width}px`);
    const tagBox = (await tag.boundingBox())!;
    const badgeBox = (await badge.boundingBox())!;
    const gap =
      direction === 'ltr'
        ? badgeBox.x - tagBox.x - tagBox.width
        : tagBox.x - badgeBox.x - badgeBox.width;
    const extra = Math.min(2, Math.max(0, width - 320));
    expect(gap).toBeCloseTo((direction === 'ltr' ? 4 : 8) + extra);
    await expect(signals).toHaveCSS('padding-inline-start', `${3 + extra}px`);
  };
  for (const width of [360, 321, 320, 260]) {
    await expectSpacing('ltr', width);
  }
  await page.evaluate(() => {
    document.querySelector('[data-web-shell-root]')?.setAttribute('dir', 'rtl');
    document.documentElement.dir = 'rtl';
  });
  await expect(page.locator('[data-web-shell-root]').first()).toHaveAttribute(
    'dir',
    'rtl',
  );
  for (const width of [360, 321, 320, 260]) {
    await expectSpacing('rtl', width);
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
