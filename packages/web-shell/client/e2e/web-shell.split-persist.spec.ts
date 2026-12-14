import { expect, test, type Page, type TestInfo } from './utils/test';
import type { DaemonPermissionRequestEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

const WORKSPACE_CWD = '/tmp/qwen-web-shell-e2e';
const MAIN_SESSION = 'split-main-session';
const SESSION_A = 'split-session-a';
const SESSION_B = 'split-session-b';
const STORAGE_KEY = 'qwen-webshell-split-sessions';

function createSplitScenario(): WebShellDaemonScenario {
  const at = '2026-07-03T00:00:00.000Z';
  return createWebShellDaemonScenario({
    workspaceCwd: WORKSPACE_CWD,
    sessionId: MAIN_SESSION,
    sessions: [
      {
        sessionId: MAIN_SESSION,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Main Session',
        clientCount: 1,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_A,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session A',
        clientCount: 0,
        hasActivePrompt: false,
      },
      {
        sessionId: SESSION_B,
        workspaceCwd: WORKSPACE_CWD,
        createdAt: at,
        updatedAt: at,
        displayName: 'Session B',
        clientCount: 0,
        hasActivePrompt: false,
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

async function openSessionMenu(page: Page, name: string): Promise<void> {
  const row = page
    .locator('[data-web-shell-session-title]', { hasText: name })
    .locator('..');
  await row.hover();
  await row.getByRole('button', { name: 'More actions', exact: true }).click();
}

test('adds sidebar sessions to split without losing existing panes or drafts @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  scenario.capabilities.features.push('standalone_sessions_v1');
  await installScenario(page, scenario, testInfo);
  await page.route(/\/standalone\/sessions\/[^/?]+$/, async (route) => {
    // Classification is a network request on current daemons, not a microtask.
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'standalone_session_not_found' }),
    });
  });
  await page.goto(`/session/${MAIN_SESSION}`);

  await openSessionMenu(page, 'Session A');
  await page
    .getByRole('menuitem', { name: 'Add to Split View', exact: true })
    .click();
  const split = page.getByTestId('split-view');
  const mainPane = page.locator(`[data-pane-session-id="${MAIN_SESSION}"]`);
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  await expect(split).toBeVisible();
  await expect(split.getByTestId('chat-pane')).toHaveCount(2);
  await expect(mainPane).toBeVisible();
  await expect(paneA).toBeVisible();
  const existingPane = await paneA.elementHandle();
  expect(existingPane).not.toBeNull();
  await paneA.locator('.cm-content').fill('Keep this split draft');
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(mainPane).toBeHidden();

  await openSessionMenu(page, 'Session B');
  await page
    .getByRole('menuitem', { name: 'Add to Split View', exact: true })
    .click();
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  await expect(mainPane).toBeVisible();
  await expect(paneA).toBeVisible();
  await expect(paneB).toBeVisible();
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await expect(paneA.locator('.cm-content')).toHaveText(
    'Keep this split draft',
  );
  expect(await existingPane!.evaluate((element) => element.isConnected)).toBe(
    true,
  );

  await openSessionMenu(page, 'Session A');
  // Session A is already a pane: the split gate disables the action and the
  // title names the cause, so the spec asserts the disabled state instead of
  // a no-op click.
  const reAdd = page.getByRole('menuitem', {
    name: 'Add to Split View',
    exact: true,
  });
  await expect(reAdd).toBeDisabled();
  await expect(reAdd).toHaveAttribute(
    'title',
    'This session is already open in Split View',
  );
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  await expect(paneA.locator('.cm-content')).toHaveText(
    'Keep this split draft',
  );
  expect(await existingPane!.evaluate((element) => element.isConnected)).toBe(
    true,
  );
  await expect
    .poll(() =>
      page.evaluate((key) => sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([MAIN_SESSION, SESSION_A, SESSION_B]));
});

test('keeps consecutive sidebar additions while the first split is opening', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  scenario.capabilities.features.push('standalone_sessions_v1');
  await installScenario(page, scenario, testInfo);
  let releaseClassification!: () => void;
  const classification = new Promise<void>((resolve) => {
    releaseClassification = resolve;
  });
  const classifiedSessions: string[] = [];
  await page.route(/\/standalone\/sessions\/[^/?]+$/, async (route) => {
    classifiedSessions.push(new URL(route.request().url()).pathname);
    await classification;
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'standalone_session_not_found' }),
    });
  });
  try {
    await page.goto(`/session/${MAIN_SESSION}`);
    for (const [name, id] of [
      ['Session A', SESSION_A],
      ['Session B', SESSION_B],
    ]) {
      await openSessionMenu(page, name);
      await page
        .getByRole('menuitem', { name: 'Add to Split View', exact: true })
        .click();
      await expect
        .poll(() => classifiedSessions.some((path) => path.endsWith(`/${id}`)))
        .toBe(true);
    }
    await expect(page.getByTestId('split-view')).toHaveCount(0);
  } finally {
    releaseClassification();
  }
  const split = page.getByTestId('split-view');
  await expect(split.getByTestId('chat-pane')).toHaveCount(3);
  for (const id of [MAIN_SESSION, SESSION_A, SESSION_B]) {
    await expect(split.locator(`[data-pane-session-id="${id}"]`)).toBeVisible();
  }
});

test('disables the sidebar split action when six panes are open', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  const scenario = createSplitScenario();
  const extraSessions = ['c', 'd', 'e', 'f'].map((suffix) => ({
    ...scenario.sessions[1],
    sessionId: `split-session-${suffix}`,
    displayName: `Session ${suffix.toUpperCase()}`,
  }));
  scenario.sessions.push(...extraSessions);
  await installScenario(page, scenario, testInfo);
  const ids = scenario.sessions
    .filter((session) => session.sessionId !== SESSION_A)
    .map((session) => session.sessionId);
  await page.goto(`/?split=${ids.join(',')}`);
  const split = page.getByTestId('split-view');
  await expect(split.getByTestId('chat-pane')).toHaveCount(6);
  await openSessionMenu(page, 'Session A');
  const add = page.getByRole('menuitem', {
    name: 'Add to Split View',
    exact: true,
  });
  await expect(add).toBeDisabled();
  // The sidebar-specific capacity message (not the overview's "select at
  // most N"): it names the cause and the remedy.
  await expect(add).toHaveAttribute(
    'title',
    /Split View already shows 6 sessions/,
  );
  await expect(split.getByTestId('chat-pane')).toHaveCount(6);
});

test('restores the split across a reload and isolates it per tab @smoke', async ({
  page,
  context,
}, testInfo) => {
  // Wide viewport so the split stays unfolded (it folds below the large-screen
  // breakpoint).
  await page.setViewportSize({ width: 1440, height: 900 });

  const scenario = createSplitScenario();
  await installScenario(page, scenario, testInfo);

  // Open the split via the deep link — the exact URL "open in new tab" produces
  // (path reset to `/`, sessions in `?split=`).
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);

  const split = page.locator('[data-testid="split-view"]');
  await expect(split).toBeVisible();
  await expect(page.locator('[data-testid="chat-pane"]')).toHaveCount(2);

  // The session set lands in per-tab storage…
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([SESSION_A, SESSION_B]));

  // …and the one-shot deep-link param is consumed so a bookmark isn't sticky.
  await expect.poll(async () => new URL(page.url()).search).toBe('');

  // Reload (URL is now bare `/`): the split comes back from storage.
  await page.reload();
  await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
  await expect(page.locator('[data-testid="chat-pane"]')).toHaveCount(2);

  // A brand-new tab has its own sessionStorage, so it must NOT inherit tab 1's
  // split. (If persistence used localStorage, this tab would wrongly reopen it.)
  const page2 = await context.newPage();
  await page2.setViewportSize({ width: 1440, height: 900 });
  await installScenario(page2, scenario, testInfo);
  await page2.goto(`/session/${MAIN_SESSION}`);
  await expect(
    page2.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page2.locator('[data-testid="split-view"]')).toHaveCount(0);
});

test('leaving the split clears storage so a refresh does not restore it', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createSplitScenario();
  await installScenario(page, scenario, testInfo);

  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);
  await expect(page.locator('[data-testid="split-view"]')).toBeVisible();
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBe(JSON.stringify([SESSION_A, SESSION_B]));

  // Leave via the split's back button.
  await page
    .locator('[data-testid="split-view"] header button')
    .first()
    .click();
  await expect(page.locator('[data-testid="split-view"]')).toHaveCount(0);
  await expect
    .poll(async () =>
      page.evaluate((key) => window.sessionStorage.getItem(key), STORAGE_KEY),
    )
    .toBeNull();

  // A refresh now lands on the normal view, not the split.
  await page.reload();
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page.locator('[data-testid="split-view"]')).toHaveCount(0);
});

test('shows session details without moving focus and preserves drafts across pane controls @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await installScenario(page, createSplitScenario(), testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);

  const split = page.getByTestId('split-view');
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  const editorA = paneA.locator('.cm-content');
  const editorB = paneB.locator('.cm-content');
  const titleB = paneB.locator('[data-slot="popover-anchor"]');
  const details = page.getByRole('dialog', { name: 'Session B', exact: true });
  await expect(editorA).toBeEditable();
  await expect(editorB).toBeEditable();
  await editorA.fill('Draft kept in session A');
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await expect(paneA.locator('header')).not.toHaveCSS('box-shadow', 'none');
  await expect(paneB.locator('header')).toHaveCSS('box-shadow', 'none');
  const headerHeight = await paneB
    .locator('header')
    .evaluate((header) => header.getBoundingClientRect().height);

  await expect(editorA).toBeFocused();
  await titleB.hover();
  await expect(details).toBeVisible();
  await expect(details).toHaveAttribute('data-side', 'bottom');
  await expect(details.getByText(SESSION_B, { exact: true })).toBeVisible();
  await expect(details.getByText(WORKSPACE_CWD, { exact: true })).toBeVisible();
  await expect(editorA).toBeFocused();
  await expect(paneB.getByTestId('chat-pane')).not.toHaveAttribute(
    'data-pane-active',
  );
  const rootBounds = await page.locator('[data-web-shell-root]').boundingBox();
  const detailsBounds = await details.boundingBox();
  expect(rootBounds).not.toBeNull();
  expect(detailsBounds).not.toBeNull();
  expect(detailsBounds!.x).toBeGreaterThanOrEqual(rootBounds!.x);
  expect(detailsBounds!.x + detailsBounds!.width).toBeLessThanOrEqual(
    rootBounds!.x + rootBounds!.width,
  );
  expect(
    await paneB
      .locator('header')
      .evaluate((header) => header.getBoundingClientRect().height),
  ).toBe(headerHeight);
  await page.screenshot({ path: testInfo.outputPath('split-details.png') });

  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .hover();
  await page.waitForTimeout(350);
  await expect(details).toHaveCount(0);
  await paneB.locator('header').click({ position: { x: 5, y: 5 } });
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await paneA.getByRole('button', { name: 'Close pane', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(editorA).toBeFocused();
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await editorB.fill('Draft kept in session B');
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneA).toBeHidden();
  await paneB
    .getByRole('button', { name: 'Restore pane', exact: true })
    .click();
  await expect(editorA).toHaveText('Draft kept in session A');
  await expect(editorB).toHaveText('Draft kept in session B');
  const paneWidths = await split
    .locator('[data-pane-session-id]')
    .evaluateAll((panes) =>
      panes.map((pane) => pane.getBoundingClientRect().width),
    );
  expect(Math.abs(paneWidths[0] - paneWidths[1])).toBeLessThan(1);

  await split.getByRole('button', { name: 'Add session' }).click();
  await split
    .getByRole('option', { name: 'Main Session', exact: true })
    .click();
  const mainPane = page.locator(`[data-pane-session-id="${MAIN_SESSION}"]`);
  await expect(mainPane.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  await mainPane
    .getByRole('button', { name: 'Close pane', exact: true })
    .click();
  await expect(mainPane).toHaveCount(0);
  await expect(split.locator('[data-pane-active]')).toHaveCount(1);
  await expect(editorA).toHaveText('Draft kept in session A');
  await expect(editorB).toHaveText('Draft kept in session B');
});

test('navigates hidden tool and question approvals without answering them @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const scenario = createSplitScenario();
  const toolEvent: DaemonPermissionRequestEvent = {
    v: 1,
    id: 1,
    type: 'permission_request',
    data: {
      requestId: 'split-tool-permission',
      sessionId: SESSION_A,
      toolCall: { name: 'Bash', input: { command: 'printf web-shell-e2e' } },
      options: [
        { optionId: 'cancel', label: 'Reject', kind: 'reject_once' },
        {
          optionId: 'proceed_always_user',
          label: 'Always allow for user',
          kind: 'allow_always',
        },
        {
          optionId: 'proceed_always_project',
          label: 'Always allow for project',
          kind: 'allow_always',
        },
        { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
      ],
    },
  };
  scenario.events = [toolEvent];
  scenario.branch = {
    sessionId: SESSION_B,
    displayName: 'Session B',
    events: [
      {
        v: 1,
        id: 1,
        type: 'permission_request',
        data: {
          requestId: 'split-question-permission',
          sessionId: SESSION_B,
          toolCall: {
            name: 'ask_user_question',
            input: {
              questions: [
                {
                  question: 'Which behavior should be checked?',
                  header: 'Check',
                  options: [
                    { label: 'Focus', description: 'Check focus retention' },
                    { label: 'Drafts', description: 'Check draft retention' },
                  ],
                  multiSelect: false,
                },
              ],
            },
          },
          options: [
            { optionId: 'allow_once', label: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', label: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    ],
  };
  const daemon = await installScenario(page, scenario, testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B}`);
  const split = page.getByTestId('split-view');
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const paneB = page.locator(`[data-pane-session-id="${SESSION_B}"]`);
  const pending = split.getByRole('button', {
    name: '2 awaiting input — Go to the next session awaiting input',
    exact: true,
  });
  await expect(
    paneA.locator('[data-web-shell-permission-panel]'),
  ).toBeVisible();
  await expect(paneB.locator('[data-web-shell-ask-panel]')).toBeVisible();
  await expect(pending).toHaveText('2 awaiting input');
  const toolbarHeight = await split
    .locator(':scope > header')
    .evaluate((header) => header.getBoundingClientRect().height);
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneB).toBeHidden();
  await expect(pending).toBeVisible();
  await pending.click();
  await expect(paneA).toBeHidden();
  await expect(paneB).toBeVisible();
  await expect(paneB).toBeFocused();
  for (const key of [
    'Enter',
    'Control+Enter',
    'Meta+Enter',
    '2',
    '3',
    'Escape',
  ]) {
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    expect(daemon.permissionRequests()).toHaveLength(0);
  }
  await expect(paneA).toBeVisible();
  await paneB.getByRole('button', { name: 'Collapse', exact: true }).click();
  await pending.click();
  await pending.click();
  await expect(paneB).toBeFocused();
  await expect(paneB.locator('[data-web-shell-ask-option]')).toHaveCount(0);
  await page.keyboard.press('Control+Enter');
  await page.waitForTimeout(50);
  expect(daemon.permissionRequests()).toHaveLength(0);
  await paneB
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await expect(paneB.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  expect(daemon.permissionRequests()).toHaveLength(0);
  await pending.click();
  await expect(paneB).toBeHidden();
  await expect(paneA).toBeVisible();
  await expect(paneA).toBeFocused();
  for (const key of ['Enter', '2', '3', 'Escape']) {
    await page.keyboard.press(key);
    await page.waitForTimeout(50);
    expect(daemon.permissionRequests()).toHaveLength(0);
  }
  await expect(paneB).toBeVisible();
  await paneA
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  await page.mouse.move(0, 0);
  expect(daemon.permissionRequests()).toHaveLength(0);
  await page.screenshot({ path: testInfo.outputPath('split-pending.png') });

  const reject = paneA.getByRole('button', { name: 'Reject', exact: true });
  const allowOnce = paneA.getByRole('button', {
    name: 'Yes, allow once',
    exact: true,
  });
  await reject.focus();
  await page.keyboard.press('ArrowDown');
  await expect(allowOnce).toBeFocused();
  expect(daemon.permissionRequests()).toHaveLength(0);

  await daemon.sse.waitForConnection(SESSION_A);
  await daemon.sendEvent({
    v: 1,
    id: 2,
    type: 'permission_resolved',
    data: {
      requestId: 'split-tool-permission',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  const onePending = split.getByRole('button', {
    name: '1 awaiting input — Go to the next session awaiting input',
    exact: true,
  });
  await expect(onePending).toHaveText('1 awaiting input');
  await expect(paneB).toBeHidden();
  await onePending.focus();
  await daemon.sendEvent({
    v: 1,
    id: 3,
    type: 'permission_resolved',
    data: {
      requestId: 'split-question-permission',
      outcome: { outcome: 'selected', optionId: 'allow_once' },
    },
  });
  await expect(onePending).toHaveCount(0);
  // Scope each live region by its own test id: the header hosts both the
  // pending-count region and the share-confirmation region, so an unscoped
  // role="status" locator is ambiguous under strict mode.
  await expect(
    split.locator('[role="status"][data-testid="split-view-pending-status"]'),
  ).toBeEmpty();
  await expect(
    split.locator('[role="status"][data-testid="split-share-status"]'),
  ).toBeEmpty();
  await expect(
    split.getByRole('button', { name: 'back', exact: true }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(paneB).toBeVisible();
  await paneB.getByRole('button', { name: 'Close pane', exact: true }).click();
  await expect(
    split.getByRole('button', {
      name: 'Go to the next session awaiting input',
    }),
  ).toHaveCount(0);
  await expect(paneA).toBeVisible();
  await expect(paneA.getByTestId('chat-pane')).toHaveAttribute(
    'data-pane-active',
  );
  expect(daemon.permissionRequests()).toHaveLength(0);
  expect(
    await split
      .locator(':scope > header')
      .evaluate((header) => header.getBoundingClientRect().height),
  ).toBe(toolbarHeight);
});

test('keeps title details inside narrow panes in an embedded shell @smoke', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1920, height: 1080 });
  await installScenario(page, createSplitScenario(), testInfo);
  await page.goto(`/?split=${SESSION_A},${SESSION_B},${MAIN_SESSION}`);
  const root = page.locator('[data-web-shell-root]');
  await expect(page.getByTestId('split-view')).toBeVisible();
  await root.evaluate((element) => {
    element.style.width = '1100px';
    element.style.marginLeft = '40px';
  });
  for (const [id, name] of [
    [SESSION_B, 'Session B'],
    [MAIN_SESSION, 'Main Session'],
  ]) {
    const pane = page.locator(`[data-pane-session-id="${id}"]`);
    await pane.locator('[data-slot="popover-anchor"]').hover();
    const details = page.getByRole('dialog', { name, exact: true });
    await expect(details).toBeVisible();
    await expect
      .poll(async () => {
        const bounds = await details.boundingBox();
        const paneBounds = await pane.boundingBox();
        const rootBounds = await root.boundingBox();
        return (
          bounds &&
          paneBounds &&
          rootBounds &&
          [paneBounds, rootBounds].every(
            (host) =>
              bounds.x >= host.x &&
              bounds.x + bounds.width <= host.x + host.width,
          )
        );
      })
      .toBe(true);
    await page.keyboard.press('Escape');
  }
});

test('supports Cmd/Ctrl+\\ toggle, searchable picker, maximized pane tabs, single toolbar QR, and open-in-chat', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installScenario(page, createSplitScenario(), testInfo);
  await page.goto(`/session/${MAIN_SESSION}`);
  await expect(page.locator('[data-web-shell-composer-editor]')).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Main Session/ }),
  ).toBeVisible();

  const split = page.getByTestId('split-view');
  // Open from single-chat view via Ctrl+\ and toggle right back to chat.
  await page.keyboard.press('Control+Backslash');
  await expect(split).toBeVisible();
  await page.keyboard.press('Control+Backslash');
  await expect(split).toHaveCount(0);
  await expect(
    page.getByRole('region', { name: 'Session Overview' }),
  ).toHaveCount(0);

  // Re-open Split View, add Session A and Session B via the searchable picker
  // using keyboard Enter, and verify the picker stays bounded inside Split View.
  await page.keyboard.press('Control+Backslash');
  await expect(split).toBeVisible();
  await split.getByRole('button', { name: 'Add session' }).click();
  const search = split.getByTestId('split-picker-search');
  await expect(search).toBeFocused();
  const pickerBox = await split
    .getByTestId('split-session-picker')
    .boundingBox();
  const splitBox = await split.boundingBox();
  expect(pickerBox).not.toBeNull();
  expect(splitBox).not.toBeNull();
  expect(pickerBox!.width).toBeLessThanOrEqual(560);
  expect(pickerBox!.x).toBeGreaterThanOrEqual(splitBox!.x - 1);
  expect(pickerBox!.x + pickerBox!.width).toBeLessThanOrEqual(
    splitBox!.x + splitBox!.width + 1,
  );
  // Filter to a session that is NOT the first row, so a broken filter (which
  // would leave Session A on top and make Enter add it) cannot pass.
  await search.fill('Session B');
  await expect(split.getByRole('option')).toHaveCount(1);
  await expect(split.getByRole('option')).toHaveAttribute(
    'aria-label',
    'Session B',
  );
  await page.keyboard.press('Enter');
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_B}"]`),
  ).toBeVisible();
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_A}"]`),
  ).toHaveCount(0);

  // Add Session A through the picker too, for the tab-strip steps below.
  await split.getByRole('button', { name: 'Add session' }).click();
  await split.getByRole('option', { name: 'Session A', exact: true }).click();
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_A}"]`),
  ).toBeVisible();

  // Global Mobile access QR renders exactly once, in the toolbar, never per pane.
  await expect(
    split.locator('[data-testid="chat-pane"] [aria-label="Mobile access"]'),
  ).toHaveCount(0);
  await expect(
    split.locator(
      '[data-testid="split-toolbar-actions"] [aria-label="Mobile access"]',
    ),
  ).toHaveCount(1);
  await expect(split.locator('[aria-label="Mobile access"]')).toHaveCount(1);

  // Maximize Main Session, draft text, switch directly to Session A via the
  // maximized tab strip, and verify drafts are preserved.
  const mainPane = page.locator(`[data-pane-session-id="${MAIN_SESSION}"]`);
  const paneA = page.locator(`[data-pane-session-id="${SESSION_A}"]`);
  const mainEditor = mainPane.getByRole('textbox');
  await mainEditor.fill('Draft kept across tab switch');
  await mainPane
    .getByRole('button', { name: 'Maximize pane', exact: true })
    .click();
  const tabs = split.getByTestId('split-maximized-tabs');
  await expect(tabs).toBeVisible();
  await tabs.getByRole('tab', { name: /Session A/ }).click();
  await expect(paneA).toBeVisible();
  await expect(mainPane).toBeHidden();
  await paneA
    .getByRole('button', { name: 'Restore pane', exact: true })
    .click();
  await expect(mainEditor).toHaveText('Draft kept across tab switch');

  // Open Session A directly in single-chat view from its pane header button.
  await paneA.getByTestId('pane-open-in-chat').click();
  await expect(split).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`/session/${SESSION_A}$`));
});

test('offers scheduled task bound sessions in the Split View picker', async ({
  page,
}, testInfo) => {
  const scenario = createSplitScenario();
  scenario.sessions = scenario.sessions.map((session) =>
    session.sessionId === SESSION_B
      ? { ...session, sourceType: 'scheduled_task' }
      : session,
  );
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: 'waiting-session',
    displayName: 'Future reminder',
    sourceType: 'scheduled_task',
    scheduledTaskPending: true,
  });
  scenario.sessions.push({
    ...scenario.sessions[0]!,
    sessionId: 'channel-session',
    displayName: 'Channel session',
    sourceType: 'channel',
  });
  await installScenario(page, scenario, testInfo);
  await page.goto(`/session/${MAIN_SESSION}`);
  await expect(page.locator('[data-web-shell-composer-editor]')).toBeVisible();
  await page.keyboard.press('Control+Backslash');
  const split = page.getByTestId('split-view');
  await split.getByRole('button', { name: 'Add session' }).click();
  await expect(
    split.getByRole('option', { name: 'Session A', exact: true }),
  ).toBeVisible();
  await expect(
    split.getByRole('option', { name: 'Channel session', exact: true }),
  ).toHaveCount(0);
  const bound = split.getByRole('option', { name: 'Session B', exact: true });
  await expect(bound).toBeVisible();
  await expect(
    split.getByRole('option', { name: 'Future reminder' }),
  ).toHaveCount(0);
  await bound.click();
  await expect(
    page.locator(`[data-pane-session-id="${SESSION_B}"]`),
  ).toBeVisible();
});
