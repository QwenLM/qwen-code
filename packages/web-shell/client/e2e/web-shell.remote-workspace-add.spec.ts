import { openSidebarSettings } from './utils/sidebar';
import {
  expect,
  test,
  type Locator,
  type Page,
  type TestInfo,
} from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type DaemonRequestRecord,
  type MockDaemonController,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

/**
 * The "connected computer" the Add workspace flow navigates the tab to. Any
 * origin works as long as it differs from the page origin; the mock daemon is
 * installed against this origin and the page controllers fall through to it.
 */
const REMOTE_ORIGIN = 'http://127.0.0.1:5199';

const REMOTE_CWD = '/srv/remote-project';
const LOCAL_CWD = '/srv/local-project';

/** Only these two exist in the mocked filesystem; each host lists one. */
const REMOTE_FOLDER = 'shared-checkout';
const LOCAL_FOLDER = 'local-checkout';

/**
 * The one directory both hosts list at their filesystem root; each host's
 * fixture below declares what lives inside it. `withAncestorDirectories`
 * derives this root listing from that key, so a browse starting at `/` can
 * descend to the folder instead of meeting a filesystem with no ancestors.
 */
const ROOT_FOLDER = 'srv';

const workspaceFeatures = [
  'session_events',
  'permission_vote',
  'session_permission_vote',
  'session_scope_override',
  'session_source_metadata',
  'dynamic_workspace_registration',
  'persistent_workspace_registration',
  'workspace_display_name',
];

/**
 * Adds the ancestor directories of every listed prefix, so a fixture declaring
 * `/srv` also lists `srv` at `/`. A real filesystem is connected: a browse that
 * starts at the root can descend to any directory on it. Without the ancestors
 * the mocked filesystem is a single directory floating in space, and the only
 * browse that could ever find anything is one seeded from a path inside it —
 * which is how a cwd belonging to a *different* machine came to look like a
 * working seed for this one.
 */
function withAncestorDirectories(
  pathSuggestions: Record<string, string[]>,
): Record<string, string[]> {
  const ancestors = new Map<string, Set<string>>();
  for (const prefix of Object.keys(pathSuggestions)) {
    const segments = prefix.split('/').filter(Boolean);
    segments.forEach((segment, depth) => {
      const parent =
        depth === 0 ? '/' : `/${segments.slice(0, depth).join('/')}/`;
      const names = ancestors.get(parent);
      if (names) {
        names.add(segment);
      } else {
        ancestors.set(parent, new Set([segment]));
      }
    });
  }
  const merged: Record<string, string[]> = {};
  for (const [parent, names] of ancestors) {
    merged[parent] = [...names].sort();
  }
  // The fixture's own entries win, so a deliberately declared listing is never
  // replaced by a synthesized one.
  return { ...merged, ...pathSuggestions };
}

function hostScenario(
  cwd: string,
  pathSuggestions: Record<string, string[]>,
): WebShellDaemonScenario {
  return createWebShellDaemonScenario({
    workspaceCwd: cwd,
    capabilities: {
      features: workspaceFeatures,
      workspaces: [{ id: 'primary', cwd, primary: true, trusted: true }],
    },
    pathSuggestions: withAncestorDirectories(pathSuggestions),
  });
}

function installHost(
  page: Page,
  scenario: WebShellDaemonScenario,
  testInfo: TestInfo,
  origin?: string,
): Promise<MockDaemonController> {
  return installMockDaemon(page, scenario, {
    baseURL: origin ?? String(testInfo.project.use.baseURL),
  });
}

/** Seed the connection catalog before the shell boots. */
async function seedConnectedComputer(page: Page): Promise<void> {
  await page.addInitScript(
    (seed: { key: string; origin: string }) => {
      try {
        window.localStorage.setItem(seed.key, JSON.stringify([seed.origin]));
      } catch {
        // Opaque origin (about:blank); this runs again per document.
      }
    },
    { key: 'qwen-remote-connections', origin: REMOTE_ORIGIN },
  );
}

async function gotoSourceShell(page: Page): Promise<string> {
  await page.goto('/');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  return page.url();
}

function addWorkspaceDialog(page: Page) {
  return page.locator('[data-web-shell-dialog-title="Add workspace"]');
}

async function openFolderBrowser(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .locator('../..')
    .hover();
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .click();
  await expect(addWorkspaceDialog(page)).toBeVisible();
}

async function selectFolderSource(page: Page, source: string): Promise<void> {
  const dialog = addWorkspaceDialog(page);
  await dialog.getByRole('combobox', { name: 'Folder source' }).click();
  await page.getByRole('option', { name: source, exact: true }).click();
}

/**
 * In browse mode a click descends one directory, so reaching a folder below the
 * filesystem root takes one click per level. Asserts the seed on the way, since
 * "starts at the browsed machine's root" is the behaviour under test: the
 * connected daemon's cwd is a path on a different machine.
 */
async function browseFromRootInto(
  dialog: Locator,
  name: string,
): Promise<void> {
  await expect(
    dialog.getByRole('combobox', { name: 'Directory path' }),
  ).toHaveValue('/');
  await dialog.getByRole('option', { name: ROOT_FOLDER }).click();
  await expect(
    dialog.getByRole('combobox', { name: 'Directory path' }),
  ).toHaveValue(`/${ROOT_FOLDER}/`);
  await expect(dialog.getByRole('option', { name })).toBeVisible();
}

async function waitForRequest(
  daemon: MockDaemonController,
  predicate: (request: DaemonRequestRecord) => boolean,
): Promise<DaemonRequestRecord> {
  await expect.poll(() => daemon.requests.some(predicate)).toBe(true);
  const request = daemon.requests.find(predicate);
  if (!request) throw new Error('Expected daemon request was not recorded.');
  return request;
}

function requestBody(request: DaemonRequestRecord): Record<string, unknown> {
  const body = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error(
      `Expected an object body for ${request.method} ${request.path}`,
    );
  }
  return body as Record<string, unknown>;
}

test('Settings adds a verified computer and returns to Connections @smoke', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );

  const sourceUrl = await gotoSourceShell(page);
  await openSidebarSettings(page);
  await page
    .getByRole('navigation', { name: 'Settings' })
    .getByRole('button', { name: /^Connections/ })
    .click();
  await page.getByLabel('Daemon address').fill(REMOTE_ORIGIN);
  await Promise.all([
    page.waitForURL(
      (url) =>
        url.origin === new URL(sourceUrl).origin &&
        url.pathname === '/settings' &&
        url.searchParams.get('settings') === 'Connections',
    ),
    page.getByRole('button', { name: 'Add connection' }).click(),
  ]);

  // `?fanout=` names the hosts this document may reach; the shell keeps it in
  // the URL so the next load's CSP still covers them, so compare without it.
  await expect
    .poll(
      () => {
        const landed = new URL(page.url());
        landed.searchParams.delete('fanout');
        return landed.href;
      },
      // Verification and return each reload the shell before the marker clears.
      { timeout: 30_000 },
    )
    .toBe(new URL('/settings?category=Connections', sourceUrl).href);
  await expect(
    page
      .getByRole('navigation', { name: 'Settings' })
      .getByRole('button', { name: /^Connections/ }),
  ).toHaveAttribute('aria-current', 'page');
  // The host group label now renders this host too, so scope to the saved
  // connection chip that adding the computer created.
  await expect(page.locator(`button[title="${REMOTE_ORIGIN}"]`)).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        JSON.parse(
          window.localStorage.getItem('qwen-remote-connections') || '[]',
        ),
      ),
    )
    .toEqual([REMOTE_ORIGIN]);

  await page.getByTestId('panel-back').click();
  await openFolderBrowser(page);
  await addWorkspaceDialog(page)
    .getByRole('combobox', { name: 'Folder source' })
    .click();
  await expect(
    page.getByRole('option', { name: '127.0.0.1:5199', exact: true }),
  ).toBeVisible();
});

test('the resumed browser lists the chosen computer directories', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const remote = await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  const sourceUrl = await gotoSourceShell(page);
  await openFolderBrowser(page);
  const sourceSelector = addWorkspaceDialog(page).getByRole('combobox', {
    name: 'Folder source',
  });
  await expect(sourceSelector).toHaveText('This computer');
  await expect(addWorkspaceDialog(page).getByRole('radio')).toHaveCount(0);
  await expect(
    addWorkspaceDialog(page).getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  await selectFolderSource(page, '127.0.0.1:5199');

  // Browsing the chosen computer no longer navigates the tab: the folder list
  // is fetched through the source daemon's proxy route and shown in place.
  await expect(page).toHaveURL(sourceUrl);
  expect(new URL(page.url()).searchParams.has('daemon')).toBe(false);

  const dialog = addWorkspaceDialog(page);
  await expect(dialog).toBeVisible();
  // The chosen computer is browsed from its own filesystem root, not from a cwd
  // belonging to this one, so walking down to its folder is part of the flow.
  await browseFromRootInto(dialog, REMOTE_FOLDER);
  // The same browser now shows only the chosen computer's folders.
  await expect(dialog.getByRole('option', { name: LOCAL_FOLDER })).toHaveCount(
    0,
  );
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
  await waitForRequest(
    remote,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );

  // Choosing a folder registers it on the chosen computer, not on the source.
  await dialog.getByRole('option', { name: REMOTE_FOLDER }).click();
  await dialog.getByRole('button', { name: 'Add this folder' }).click();
  const added = await waitForRequest(
    remote,
    (request) => request.method === 'POST' && request.path === '/workspaces',
  );
  expect(requestBody(added)['cwd']).toBe(`/srv/${REMOTE_FOLDER}/`);
  expect(
    local.requests.filter(
      (request) => request.method === 'POST' && request.path === '/workspaces',
    ),
  ).toEqual([]);

  // Confirming the add is what hands the tab over to the chosen computer.
  await expect
    .poll(() => new URL(page.url()).searchParams.get('daemon'))
    .toBe(REMOTE_ORIGIN);
});

test('cancelling returns to the exact source tab', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const remote = await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  await gotoSourceShell(page);
  const sourceUrl = page.url();
  await openFolderBrowser(page);
  await selectFolderSource(page, '127.0.0.1:5199');
  await browseFromRootInto(addWorkspaceDialog(page), REMOTE_FOLDER);

  await addWorkspaceDialog(page)
    .getByRole('button', { name: 'Cancel', exact: true })
    .click();

  // Back on the source tab, with the resume marker and any credential gone.
  await expect(page).toHaveURL(sourceUrl);
  await expect(addWorkspaceDialog(page)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: 'Add workspace', exact: true }),
  ).toBeVisible();
  // `?fanout=` outlives the flow by design (it keeps the next load's CSP
  // covering the saved hosts), so only the resume marker must be gone.
  const residualParams = new URL(page.url()).searchParams;
  residualParams.delete('fanout');
  expect(residualParams.toString()).toBe('');
  expect(
    remote.requests.filter(
      (request) => request.method === 'POST' && request.path === '/workspaces',
    ),
  ).toEqual([]);
});

test('the folder source selector can return to this computer', async ({
  page,
}, testInfo) => {
  await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);

  const sourceUrl = await gotoSourceShell(page);
  const sourceOrigin = new URL(sourceUrl).origin;
  await openFolderBrowser(page);
  await selectFolderSource(page, '127.0.0.1:5199');
  await browseFromRootInto(addWorkspaceDialog(page), REMOTE_FOLDER);

  await selectFolderSource(page, 'This computer');

  // The browser stays open on the source tab, without a separate host chooser
  // or a second "unfamiliar address" confirmation.
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  await expect(page).toHaveURL(sourceUrl);
  const dialog = addWorkspaceDialog(page);
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  expect(new URL(page.url()).origin).toBe(sourceOrigin);
});

test('the default source browses local folders without reloading the shell', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  await installHost(
    page,
    hostScenario(REMOTE_CWD, { '/srv': [REMOTE_FOLDER] }),
    testInfo,
    REMOTE_ORIGIN,
  );
  await seedConnectedComputer(page);
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await gotoSourceShell(page);
  const sourceUrl = page.url();
  await openFolderBrowser(page);
  const dialog = addWorkspaceDialog(page);
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await expect(dialog.getByRole('radio')).toHaveCount(0);

  // The daemon this tab already talks to needs no handover, so the shell is
  // never reloaded — the open session and its socket survive the add.
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  expect(new URL(page.url()).origin).toBe(new URL(sourceUrl).origin);
  expect(new URL(page.url()).searchParams.has('addRemoteWorkspace')).toBe(
    false,
  );
  expect(loads).toHaveLength(1);
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
});

test('sends the first desktop key to the path with Browse available', async ({
  page,
}, testInfo) => {
  const scenario = hostScenario(LOCAL_CWD, { '/srv/': [LOCAL_FOLDER] });
  scenario.capabilities.features = [
    ...workspaceFeatures,
    'native_directory_picker',
    'git_workspace_clone',
  ];
  await installHost(page, scenario, testInfo);
  await gotoSourceShell(page);
  await openFolderBrowser(page);
  const dialog = addWorkspaceDialog(page);
  const path = dialog.getByRole('combobox', { name: 'Directory path' });
  await expect(dialog.getByRole('button', { name: /Browse/ })).toBeVisible();
  await expect(path).toHaveValue('/srv/');
  await page.keyboard.press('x');
  await expect(path).toHaveValue('/srv/x');
  await expect(path).toBeFocused();
});

test.describe('phone folder browser', () => {
  test.use({ hasTouch: true, viewport: { width: 393, height: 852 } });

  async function openPhoneBrowser(page: Page, testInfo: TestInfo) {
    const folders = Array.from({ length: 8 }, (_, i) => `project-${i}`);
    const scenario = hostScenario(LOCAL_CWD, {
      '/srv/': folders,
      '/srv/project-0/': ['child'],
      '/srv/project-7/': ['item'],
    });
    scenario.capabilities.features = [
      ...workspaceFeatures,
      'native_directory_picker',
      'git_workspace_clone',
    ];
    const local = await installHost(page, scenario, testInfo);
    await gotoSourceShell(page);
    await page.getByRole('button', { name: 'Toggle menu' }).tap();
    await page
      .getByRole('button', { name: 'Add workspace', exact: true })
      .tap();
    const dialog = addWorkspaceDialog(page);
    const path = dialog.getByRole('combobox', { name: 'Directory path' });
    const options = dialog.getByRole('option');
    await expect(options).toHaveCount(folders.length);

    return { local, dialog, path, options };
  }

  test('keeps the path and child visible after keyboard wraparound', async ({
    page,
  }, testInfo) => {
    const { path, options } = await openPhoneBrowser(page, testInfo);
    await path.tap();
    await page.setViewportSize({ width: 852, height: 393 });
    await expect(path).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('ArrowUp');
    await expect(options.last()).toHaveAttribute('aria-selected', 'true');
    await expect(options.last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Enter');
    await expect(path).toHaveValue('/srv/project-7/');
    await expect(options).toHaveCount(1);
    await expect(options).toHaveText('item/');
    await expect(path).toBeFocused();
    await expect(path).toBeInViewport({ ratio: 1 });
    await expect(options).toBeInViewport({ ratio: 1 });
  });

  test('keeps the path and actions in view while choosing a folder', async ({
    page,
  }, testInfo) => {
    const { local, dialog, path, options } = await openPhoneBrowser(
      page,
      testInfo,
    );
    const add = dialog.getByRole('button', { name: 'Add this folder' });
    const cancel = dialog.getByRole('button', { name: 'Cancel' });

    const fullscreen = dialog.getByRole('button', {
      name: 'Fullscreen',
      exact: true,
    });
    await expect(fullscreen).toBeFocused();
    expect((await fullscreen.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    // Check geometry before a tap can scroll the dialog to its target.
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await expect(
      dialog.getByRole('button', { name: /Browse/ }),
    ).toBeInViewport();
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(path).toBeInViewport({ ratio: 1 });
    const list = dialog.getByRole('listbox');
    await expect(list).toBeInViewport({ ratio: 1 });
    const box = (await list.boundingBox())!;
    expect((await path.boundingBox())!.width).toBeCloseTo(box.width, 0);
    // WebKit can lose a fraction of a pixel subtracting two viewport
    // coordinates after rotation. Read the laid-out border box directly.
    const borderBoxHeight = (locator: Locator) =>
      locator.evaluate(
        (element) =>
          new Promise<number>((resolve) => {
            const observer = new ResizeObserver(([entry]) => {
              observer.disconnect();
              resolve(entry.borderBoxSize[0].blockSize);
            });
            observer.observe(element, { box: 'border-box' });
          }),
      );
    // Chromium can round a scrollable list's intersection by half a pixel.
    const expectRowInList = async (option: Locator) => {
      const row = (await option.boundingBox())!;
      expect(row.x).toBeGreaterThanOrEqual(box.x);
      expect(row.x + row.width).toBeLessThanOrEqual(box.x + box.width);
      expect(row.y).toBeGreaterThanOrEqual(box.y);
      expect(row.y + row.height).toBeLessThanOrEqual(box.y + box.height);
    };
    await expectRowInList(options.nth(2));
    await path.tap();
    await expect(path).toBeFocused();
    // Scrolling under a stationary mouse must not change keyboard selection.
    await options.nth(1).hover();
    await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true');
    await path.press('ArrowUp');
    await expect(options.first()).toHaveAttribute('aria-selected', 'true');
    await path.press('ArrowUp');
    await expect(options.last()).toHaveAttribute('aria-selected', 'true');
    await expectRowInList(options.last());
    await path.press('ArrowDown');
    await expect(options.first()).toHaveAttribute('aria-selected', 'true');
    await expectRowInList(options.first());

    await page.route(
      '**/workspaces',
      (route) =>
        route.fulfill({
          status: 400,
          json: { error: 'Cannot add this folder' },
        }),
      { times: 1 },
    );
    await add.tap();
    await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(add).toBeInViewport({ ratio: 1 });

    await options.first().tap();
    await expect(path).toHaveValue('/srv/project-0/');
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(options).toHaveCount(1);
    await expect(options).toHaveText('child/');
    await expect(options).toBeInViewport({ ratio: 1 });
    expect(await borderBoxHeight(list)).toBeGreaterThanOrEqual(112);
    expect((await options.boundingBox())!.height).toBeGreaterThanOrEqual(44);

    await page.setViewportSize({ width: 852, height: 393 });
    await expect(path).toBeInViewport({ ratio: 1 });
    await expect(options).toBeInViewport({ ratio: 1 });
    await expect(fullscreen).toBeInViewport({ ratio: 1 });
    await expect(add).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    expect((await add.boundingBox())!.width).toBe(
      (await cancel.boundingBox())!.width,
    );
    expect(await borderBoxHeight(list)).toBeGreaterThanOrEqual(112);
    expect((await options.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await fullscreen.tap();
    await expect(dialog).toHaveAttribute('data-fullscreen', 'true');
    await dialog.getByRole('button', { name: 'Exit fullscreen' }).tap();
    await expect(dialog).not.toHaveAttribute('data-fullscreen');
    await options.tap();
    await expect(path).toHaveValue('/srv/project-0/child/');
    const status = dialog.getByRole('status');
    await expect(status).toHaveText('No subfolders in this directory.');
    expect(await borderBoxHeight(status)).toBeGreaterThanOrEqual(112);
    await page.setViewportSize({ width: 393, height: 852 });
    await expect(status).toBeInViewport({ ratio: 1 });
    expect(await borderBoxHeight(status)).toBeGreaterThanOrEqual(112);
    await expect(add).toBeInViewport({ ratio: 1 });
    await add.tap();
    const added = await waitForRequest(
      local,
      (request) => request.method === 'POST' && request.path === '/workspaces',
    );
    expect(requestBody(added)['cwd']).toBe('/srv/project-0/child/');
  });
});

test('with no connected computer the folder browser opens directly', async ({
  page,
}, testInfo) => {
  const local = await installHost(
    page,
    hostScenario(LOCAL_CWD, { '/srv': [LOCAL_FOLDER] }),
    testInfo,
  );
  const loads: string[] = [];
  page.on('load', () => loads.push(page.url()));

  await gotoSourceShell(page);
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .locator('../..')
    .hover();
  await page
    .getByRole('button', { name: 'Add workspace', exact: true })
    .click();

  // There is still no intermediate location step. The selector has only the
  // current computer until a remote is configured in Settings > Connections.
  const dialog = addWorkspaceDialog(page);
  await expect(
    dialog.getByRole('option', { name: LOCAL_FOLDER }),
  ).toBeVisible();
  await expect(dialog.getByRole('radio')).toHaveCount(0);
  await expect(
    dialog.getByRole('combobox', { name: 'Folder source' }),
  ).toHaveText('This computer');
  await dialog.getByRole('combobox', { name: 'Folder source' }).click();
  await expect(page.getByRole('option')).toHaveCount(1);
  expect(loads).toHaveLength(1);
  await waitForRequest(
    local,
    (request) =>
      request.method === 'GET' &&
      request.path === '/workspace-path-suggestions',
  );
});
