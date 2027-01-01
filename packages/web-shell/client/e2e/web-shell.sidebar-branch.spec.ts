import { expect, test, type Page, type TestInfo } from '@playwright/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
  type MockDaemonController,
} from './utils/mockDaemon';
import { openRecentActivity } from './utils/sidebar';

const workspaceCwd = '/tmp/web-shell-branch-project';
const currentSessionId = 'current-chat';
const savedSessionId = 'saved-chat';
const nextSessionId = 'next-chat';
const branchSessionId = 'new-chat-branch';
const currentTitle = 'Release checklist';
const savedTitle = 'Review onboarding';
const nextTitle = 'Plan the next release';

test.use({ viewport: { width: 1200, height: 760 } });

function chatHistory(title: string) {
  return [
    userTextEvent(`Plan ${title}`, { id: 1 }),
    assistantTextEvent(`Latest answer in ${title}`, { id: 2 }),
    turnCompleteEvent('p-source', { id: 3 }),
  ];
}

function sidebarRow(page: Page, title: string) {
  return page
    .locator('[data-sidebar-shell] [class*="sessionRow"]')
    .filter({ has: page.getByText(title, { exact: true }) })
    .first();
}

async function openBranchMenu(page: Page, title: string, keyboard = false) {
  const row = sidebarRow(page, title);
  const trigger = row.getByRole('button', {
    name: 'More actions',
    exact: true,
  });
  if (keyboard) {
    await trigger.press('Space');
  } else {
    await row.hover();
    await trigger.click();
  }
  return page.getByRole('menu').getByRole('menuitem', { name: 'Branch chat' });
}

async function setupSidebar(
  page: Page,
  testInfo: TestInfo,
  sourceTitle: string,
  savedWorktree = false,
) {
  const worktreePath = `${workspaceCwd}/.qwen/worktrees/saved`;
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId: currentSessionId,
    displayName: currentTitle,
    capabilities: {
      features: [
        'session_events',
        'session_branch',
        'workspace_qualified_rest_core',
      ],
      workspaces: [
        { id: 'primary', cwd: workspaceCwd, primary: true, trusted: true },
      ],
    },
    sessions: [
      { sessionId: currentSessionId, displayName: currentTitle, workspaceCwd },
      {
        sessionId: savedSessionId,
        displayName: savedTitle,
        workspaceCwd: savedWorktree ? worktreePath : workspaceCwd,
        ...(savedWorktree
          ? { worktree: { slug: 'saved', path: worktreePath, branch: '' } }
          : {}),
      },
      { sessionId: nextSessionId, displayName: nextTitle, workspaceCwd },
      {
        sessionId: 'working-chat',
        displayName: 'Working conversation',
        workspaceCwd,
        hasActivePrompt: true,
      },
    ],
    events: chatHistory(currentTitle),
    branch: {
      sessionId: branchSessionId,
      clientId: 'branch-chat-client',
      displayName: `${sourceTitle} (Branch)`,
      events: chatHistory(sourceTitle),
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  if (savedWorktree) {
    // The daemon lists cold Worktree sessions in their primary catalog even
    // when their persisted workspaceCwd names the Worktree checkout.
    await page.route(
      (url) =>
        [
          `/workspaces/${encodeURIComponent(workspaceCwd)}/sessions`,
          `/workspace/${encodeURIComponent(workspaceCwd)}/sessions`,
        ].includes(url.pathname) && url.searchParams.get('group') !== 'pinned',
      (route) =>
        route.fulfill({ json: { sessions: daemon.scenario.sessions } }),
    );
  }
  await page.goto(`/session/${currentSessionId}?lang=en`);
  await daemon.sse.waitForConnection(currentSessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: currentSessionId, replayedCount: 3 }),
  );
  const messages = page.locator('[data-web-shell-message-list]');
  await expect(messages).toContainText(`Latest answer in ${currentTitle}`);
  return { daemon, messages };
}

for (const source of ['current', 'saved', 'saved Worktree'] as const) {
  test(`branches the latest history of the ${source} chat from the sidebar`, async ({
    page,
  }, testInfo) => {
    const sourceId = source === 'current' ? currentSessionId : savedSessionId;
    const sourceTitle = source === 'current' ? currentTitle : savedTitle;
    const { daemon, messages } = await setupSidebar(
      page,
      testInfo,
      sourceTitle,
      source === 'saved Worktree',
    );
    await (await openBranchMenu(page, sourceTitle)).click();

    await expect
      .poll(() => daemon.branchRequests())
      .toMatchObject([{ path: `/session/${sourceId}/branch` }]);
    expect(daemon.branchRequests()[0]?.body).toEqual({});
    await expect(page).toHaveURL(
      new RegExp(`/session/${branchSessionId}(?:[?#]|$)`),
    );
    await daemon.sse.waitForConnection(branchSessionId);
    await daemon.sendEvent(
      replayCompleteEvent({ sessionId: branchSessionId, replayedCount: 3 }),
    );
    await expect(messages).toContainText(`Latest answer in ${sourceTitle}`);
    if (source !== 'current') {
      const resumes = daemon.requests.filter(
        (request) => request.path === `/session/${savedSessionId}/resume`,
      );
      expect(resumes).toMatchObject([
        { method: 'POST', body: { cwd: workspaceCwd } },
      ]);
      expect(resumes[0]?.headers['x-qwen-client-id']).toBeUndefined();
      expect(daemon.requests).not.toContainEqual(
        expect.objectContaining({ path: `/session/${savedSessionId}/load` }),
      );
    }
  });
}

test('opens Recent chat actions for a mouse click and a finger tap @smoke', async ({
  page,
}, testInfo) => {
  await setupSidebar(page, testInfo, savedTitle);
  const recent = await openRecentActivity(page);
  const row = recent.getByRole('button', {
    name: new RegExp(`^${savedTitle}`),
  });
  const more = row.getByRole('button', { name: 'More actions', exact: true });
  await row.hover();
  await more.click();
  const menu = page.getByRole('menu');
  await expect(
    menu.getByRole('menuitem', { name: 'Branch chat' }),
  ).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  await more.dispatchEvent('pointerdown', { pointerType: 'touch' });
  await expect(
    page
      .locator('[data-web-shell-session-action-sheet]')
      .getByRole('button', { name: 'Branch chat' }),
  ).toBeEnabled();
  await expect(menu).toBeHidden();
});

function publishSavedBranch(daemon: MockDaemonController) {
  daemon.scenario.sessions.push({
    sessionId: branchSessionId,
    workspaceCwd,
    displayName: `${savedTitle} (Branch)`,
  });
}

async function holdSavedBranch(page: Page, daemon: MockDaemonController) {
  const requested = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  await page.route(`**/session/${savedSessionId}/branch`, async (route) => {
    requested.resolve();
    await ready.promise;
    publishSavedBranch(daemon);
    await route.fallback();
  });
  return { requested: requested.promise, release: ready.resolve };
}

test('keeps navigation after a pending sidebar branch completes', async ({
  page,
}, testInfo) => {
  const { daemon } = await setupSidebar(page, testInfo, savedTitle);
  await expect(
    await openBranchMenu(page, 'Working conversation', true),
  ).toBeDisabled();
  await page.keyboard.press('Escape');

  const branch = await holdSavedBranch(page, daemon);
  try {
    await (await openBranchMenu(page, savedTitle)).click();
    await branch.requested;
    await expect(await openBranchMenu(page, savedTitle, true)).toBeDisabled();
    await page.keyboard.press('Escape');
    await sidebarRow(page, nextTitle).click();
    await daemon.sse.waitForConnection(nextSessionId);
    await daemon.sendEvent(replayCompleteEvent({ sessionId: nextSessionId }));
  } finally {
    branch.release();
  }
  await expect(sidebarRow(page, `${savedTitle} (Branch)`)).toBeVisible();
  await expect(await openBranchMenu(page, savedTitle)).toBeEnabled();
  await expect(page).toHaveURL(
    new RegExp(`/session/${nextSessionId}(?:[?#]|$)`),
  );
  expect(daemon.branchRequests()).toHaveLength(1);
  expect(
    daemon.requests.some(
      (request) => request.path === `/session/${branchSessionId}/load`,
    ),
  ).toBe(false);
});

test('preserves browser Back while a branch from a draft is pending', async ({
  page,
}, testInfo) => {
  const { daemon } = await setupSidebar(page, testInfo, savedTitle);
  await page
    .locator('[data-sidebar-shell]')
    .getByRole('button', { name: 'New session', exact: true })
    .first()
    .click();
  const currentUrl = new RegExp(`/session/${currentSessionId}(?:[?#]|$)`);
  await expect(page).not.toHaveURL(currentUrl);

  const branch = await holdSavedBranch(page, daemon);
  const loadRequested = Promise.withResolvers<void>();
  const loadReady = Promise.withResolvers<void>();
  await page.route(`**/session/${currentSessionId}/load`, async (route) => {
    loadRequested.resolve();
    await loadReady.promise;
    await route.fallback();
  });
  try {
    await (await openBranchMenu(page, savedTitle)).click();
    await branch.requested;
    await page.evaluate(() => window.history.back());
    await loadRequested.promise;
    branch.release();
    await expect(sidebarRow(page, `${savedTitle} (Branch)`)).toBeVisible();
    await expect(page).toHaveURL(currentUrl);
    expect(
      daemon.requests.some(
        (request) => request.path === `/session/${branchSessionId}/load`,
      ),
    ).toBe(false);
  } finally {
    branch.release();
    loadReady.resolve();
  }
});

test('keeps a published branch in the sidebar if it cannot be opened', async ({
  page,
}, testInfo) => {
  const { daemon } = await setupSidebar(page, testInfo, savedTitle);
  await page.route(`**/session/${savedSessionId}/branch`, async (route) => {
    publishSavedBranch(daemon);
    await route.fallback();
  });
  await page.route(`**/session/${branchSessionId}/load`, async (route) => {
    await route.fulfill({
      status: 500,
      json: { error: 'Could not load branch' },
    });
  });
  await (await openBranchMenu(page, savedTitle)).click();
  await expect(
    page.getByText('The branch was created. Open it from the session list.'),
  ).toBeVisible();
  await expect(sidebarRow(page, `${savedTitle} (Branch)`)).toBeVisible();
});
