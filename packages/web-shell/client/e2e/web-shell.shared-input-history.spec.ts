import { devices, expect, test, type Locator, type Page } from './utils/test';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonClient, DaemonSessionClient } from '@qwen-code/sdk';
import {
  spawnDaemon,
  type SpawnedDaemon,
} from '../../../../integration-tests/cli/_daemon-harness.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const token = 'shared-input-history-test';
const editorSelector =
  '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]';
let daemon: SpawnedDaemon;
let root: string;
let workspace: string;

// Only the ACP model child is replaced; HTTP, SSE and history files are real.
test.skip(process.platform === 'win32', 'Daemon harness requires POSIX');
test.setTimeout(120_000);

test.beforeAll(async ({ browserName: _browserName }, testInfo) => {
  root = await realpath(
    await mkdtemp(join(tmpdir(), 'qwen-shared-input-history-')),
  );
  workspace = join(root, 'workspace');
  const home = join(root, 'home');
  await Promise.all([
    mkdir(join(workspace, '.qwen'), { recursive: true }),
    mkdir(home, { recursive: true }),
  ]);
  const settings = JSON.stringify({
    security: { folderTrust: { enabled: true } },
  });
  await Promise.all([
    writeFile(join(workspace, '.qwen', 'settings.json'), settings),
    writeFile(join(home, 'settings.json'), settings),
  ]);
  const configuredBaseUrl =
    testInfo.project.use.baseURL ??
    process.env['PLAYWRIGHT_BASE_URL'] ??
    `http://127.0.0.1:${Number(process.env['PLAYWRIGHT_PORT'] ?? 5174)}`;
  const allowedOrigin = new URL(configuredBaseUrl).origin;
  daemon = await spawnDaemon({
    workspaceCwd: workspace,
    token,
    cliBin: join(repoRoot, 'dist/cli.js'),
    bootTimeoutMs: 30_000,
    extraArgs: ['--enable-session-shell', '--allow-origin', allowedOrigin],
    envDrop: [/^QWEN_/, /^OPENAI_/, /^ANTHROPIC_/, /^AWS_/],
    env: {
      HOME: home,
      QWEN_HOME: home,
      QWEN_RUNTIME_DIR: join(root, 'runtime'),
      QWEN_CLI_ENTRY: join(
        repoRoot,
        'integration-tests/fixtures/mock-acp-child/agent.mjs',
      ),
      MOCK_ACP_PROMPT_DELAY_MS: '500',
    },
  });
  await daemon.client.grantWorkspaceTrust();
});

test.afterAll(async () => {
  await daemon?.dispose();
  if (root) {
    await rm(root, { recursive: true, force: true });
  }
});

const editor = (page: Page) => page.locator(editorSelector).first();

async function expectEditorText(locator: Locator, text: string) {
  await expect
    .poll(() =>
      locator.evaluate((element) =>
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement
          ? element.value
          : element.textContent,
      ),
    )
    .toBe(text);
}

async function writeDraft(page: Page, text: string) {
  await editor(page).click();
  await editor(page).press('ControlOrMeta+A');
  await editor(page).pressSequentially(text);
}

async function submit(page: Page, text: string) {
  const admitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/prompt'),
  );
  await writeDraft(page, text);
  await page.getByRole('button', { name: 'Send message' }).click();
  const response = await admitted;
  expect([200, 202]).toContain(response.status());
  await expect(response.json()).resolves.toMatchObject({
    promptId: expect.any(String),
  });
}

test('refreshes an open mobile history from another desktop client @smoke', async ({
  browser,
  baseURL,
}) => {
  test.skip(
    process.env['WEB_SHELL_E2E_USE_PREVIEW'] === '1',
    'Mock ACP child omits forwarded methods; covered in dev-mode E2E',
  );
  const client = await DaemonSessionClient.createOrAttach(
    new DaemonClient({ baseUrl: daemon.base, token }),
    { workspaceCwd: workspace },
    'desktop-sdk-client',
  );
  expect((await client.shellCommand('printf desktop-shell')).exitCode).toBe(0);
  const context = await browser.newContext({
    ...devices['Pixel 7'],
    viewport: { width: 390, height: 844 },
  });
  let desktop: Page | undefined;
  try {
    const mobile = await context.newPage();
    await mobile.addInitScript(() => {
      localStorage.setItem(
        'qwen-web-shell-history',
        JSON.stringify(['local-only-pending']),
      );
    });
    const harnessUrl = (clientId: string) => {
      const params = new URLSearchParams({
        daemon: daemon.base,
        token,
        sessionId: client.sessionId,
        clientId,
        cwd: workspace,
      });
      return `${baseURL}/e2e/live-input-history-harness.html?${params}`;
    };
    await mobile.goto(harnessUrl('browser-mobile'));
    await expect(editor(mobile)).toBeEditable();
    await writeDraft(mobile, 'draft-not-submitted');
    await mobile.getByRole('button', { name: 'Add to message' }).click();
    await mobile
      .locator('[data-web-shell-mobile-add-menu]')
      .getByRole('button', { name: 'Input history' })
      .click();
    const historyPanel = mobile
      .locator('[data-web-shell-composer-history-search]')
      .locator('..')
      .locator('..');
    const historyEntries = historyPanel.locator('button:has(span)');
    await expect(historyEntries).toHaveCount(1);
    await expect(historyPanel).toContainText('local-only-pending');

    desktop = await browser.newPage({
      viewport: { width: 1280, height: 900 },
    });
    await desktop.goto(harnessUrl('browser-desktop'));
    await expect(editor(desktop)).toBeEditable();
    await submit(desktop, 'desktop-original');
    await expect
      .poll(() =>
        historyEntries.locator(':scope > span:nth-child(2)').allTextContents(),
      )
      .toEqual(['desktop-original', 'local-only-pending']);
    await submit(desktop, 'desktop-followup');
    await expect
      .poll(() =>
        historyEntries.locator(':scope > span:nth-child(2)').allTextContents(),
      )
      .toEqual(['desktop-followup', 'desktop-original', 'local-only-pending']);

    await historyPanel
      .getByRole('button', { name: 'close', exact: true })
      .click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    // Touch editing-row Up/Down buttons also page shared history and restore the draft.
    const mobileUp = mobile.locator('[data-web-shell-mobile-caret-up]');
    const mobileDown = mobile.locator('[data-web-shell-mobile-caret-down]');
    await mobileUp.click();
    await expectEditorText(editor(mobile), 'desktop-followup');
    await mobileUp.click();
    await expectEditorText(editor(mobile), 'desktop-original');
    await mobileDown.click();
    await expectEditorText(editor(mobile), 'desktop-followup');
    await mobileDown.click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    // The editing-row entry reaches the same shared history in one tap,
    // without opening the Add drawer first.
    await mobile.locator('[data-web-shell-mobile-history]').click();
    await expect(historyEntries).toHaveCount(3);
    await expect(historyPanel).toContainText('desktop-followup');
    await expect(historyPanel).toContainText('desktop-original');
    await historyPanel
      .getByRole('button', { name: 'close', exact: true })
      .click();
    await expectEditorText(editor(mobile), 'draft-not-submitted');

    const persisted = await fetch(`${daemon.base}/workspace/input-history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(persisted.status).toBe(200);
    await expect(persisted.json()).resolves.toMatchObject({
      entries: ['desktop-original', 'desktop-followup'],
    });
  } finally {
    await desktop?.close().catch(() => {});
    await context.close().catch(() => {});
  }
});

test('ranks frequent prompts, syncs pin/delete across devices, and supports one-tap send', async ({
  browser,
  baseURL,
}) => {
  // Clear prior test's entries via the new DELETE route so this scenario starts clean.
  for (const prior of ['desktop-original', 'desktop-followup']) {
    const del = await fetch(`${daemon.base}/workspace/input-history`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'prompt', entry: prior }),
    });
    expect(del.status).toBe(200);
  }

  const client = await DaemonSessionClient.createOrAttach(
    new DaemonClient({ baseUrl: daemon.base, token }),
    { workspaceCwd: workspace },
    'desktop-sdk-frecency',
  );
  const harnessUrl = (clientId: string) => {
    const params = new URLSearchParams({
      daemon: daemon.base,
      token,
      sessionId: client.sessionId,
      clientId,
      cwd: workspace,
    });
    return `${baseURL}/e2e/live-input-history-harness.html?${params}`;
  };

  const desktopContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const mobileContext = await browser.newContext({
    ...devices['Pixel 7'],
    viewport: { width: 390, height: 844 },
  });
  try {
    const desktop = await desktopContext.newPage();
    await desktop.goto(harnessUrl('browser-desktop-frecency'));
    await expect(editor(desktop)).toBeEditable();

    // Build real history with a frequent prompt, a parameterized slash command,
    // a bare slash command, and a one-off prompt.
    await submit(desktop, '处理 CI 报错和评论');
    await submit(desktop, '处理 CI 报错和评论');
    await submit(desktop, '/review --effort high');
    await submit(desktop, 'check build output');
    const helpSeed = await fetch(`${daemon.base}/workspace/input-history`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ kind: 'prompt', entry: '/help' }),
    });
    expect(helpSeed.status).toBe(200);
    const sentinelSeed = await fetch(`${daemon.base}/workspace/input-history`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'prompt',
        entry: 'daemon-seeded-sentinel',
      }),
    });
    expect(sentinelSeed.status).toBe(200);

    // Open history via desktop Add menu (discoverable mouse entry).
    await desktop.getByTestId('composer-add-menu-trigger').click();
    await desktop.getByTestId('composer-add-menu-history').click();
    const desktopPanel = desktop.locator(
      '[data-web-shell-composer-history-panel]',
    );
    await expect(desktopPanel).toBeVisible();

    // Wait for daemon-seeded non-slash sentinel before asserting bare `/help`
    // is hidden so the negative assertion cannot pass vacuously before sync.
    await expect(desktopPanel).toContainText('daemon-seeded-sentinel');

    // Frequent section surfaces the repeated prompt with ×2 badge; bare `/help`
    // is hidden while parameterized `/review --effort high` remains searchable.
    await expect(
      desktopPanel.locator('[data-web-shell-history-section]'),
    ).toHaveText(['Frequent', 'Recent']);
    await expect(
      desktopPanel.locator('button:has(span) > span:nth-child(2)').first(),
    ).toHaveText('处理 CI 报错和评论');
    await expect(
      desktopPanel.locator('[data-web-shell-history-count]').first(),
    ).toHaveText('×2');
    await expect(desktopPanel).toContainText('/review --effort high');
    await expect(desktopPanel).not.toContainText('/help');

    // Keyboard ArrowDown / ArrowUp moves selection inside the history panel.
    const searchInput = desktopPanel.locator(
      '[data-web-shell-composer-history-search]',
    );
    await expect(searchInput).toBeFocused();
    await searchInput.press('ArrowDown');
    await expect(
      desktopPanel
        .locator('[data-web-shell-history-row]')
        .nth(1)
        .locator('button:has(span) > span:nth-child(1)'),
    ).toHaveText('›');
    await searchInput.press('ArrowUp');
    await expect(
      desktopPanel
        .locator('[data-web-shell-history-row]')
        .nth(0)
        .locator('button:has(span) > span:nth-child(1)'),
    ).toHaveText('›');

    // Multi-token search matches across non-contiguous words.
    await searchInput.fill('ci 评论');
    await expect(
      desktopPanel.locator('[data-web-shell-history-row]'),
    ).toHaveCount(1);
    await expect(desktopPanel).toContainText('处理 CI 报错和评论');
    await searchInput.fill('');

    // Pin 'check build output' on desktop -> promotes into Pinned section.
    const buildRow = desktopPanel
      .locator('[data-web-shell-history-row]')
      .filter({ hasText: 'check build output' });
    const pinPatched = desktop.waitForResponse(
      (res) =>
        res.request().method() === 'PATCH' &&
        res.url().includes('/input-history'),
    );
    await buildRow.locator('[data-web-shell-history-pin]').click();
    expect((await pinPatched).status()).toBe(200);
    await expect(
      desktopPanel.locator('[data-web-shell-history-section]'),
    ).toHaveText(['Pinned', 'Frequent', 'Recent']);
    await expect(
      desktopPanel.locator('button:has(span) > span:nth-child(2)').first(),
    ).toHaveText('check build output');

    // Open mobile client -> syncs Pinned and Frequent sections from daemon.
    const mobile = await mobileContext.newPage();
    await mobile.goto(harnessUrl('browser-mobile-frecency'));
    await expect(editor(mobile)).toBeEditable();
    await mobile.locator('[data-web-shell-mobile-history]').click();
    const mobilePanel = mobile.locator(
      '[data-web-shell-composer-history-panel]',
    );
    await expect(mobilePanel).toBeVisible();
    await expect(
      mobilePanel.locator('[data-web-shell-history-section]'),
    ).toHaveText(['Pinned', 'Frequent', 'Recent']);
    await expect(
      mobilePanel.locator('button:has(span) > span:nth-child(2)').first(),
    ).toHaveText('check build output');

    // One-tap send on mobile submits the frequent prompt directly and increments count to ×3.
    const frequentEntryMobile = mobilePanel
      .locator('[data-web-shell-history-item]')
      .filter({ hasText: '处理 CI 报错和评论' });
    const sentPrompt = mobile.waitForResponse(
      (res) =>
        res.request().method() === 'POST' && res.url().endsWith('/prompt'),
    );
    await frequentEntryMobile.locator('[data-web-shell-history-send]').tap();
    expect([200, 202]).toContain((await sentPrompt).status());
    await expect(mobilePanel).toHaveCount(0);

    // Reopen mobile history -> count incremented to ×3; delete pinned entry and verify sync.
    await mobile.locator('[data-web-shell-mobile-history]').click();
    await expect(
      mobilePanel.locator('[data-web-shell-history-count]').first(),
    ).toHaveText('×3');
    const pinnedEntryMobile = mobilePanel
      .locator('[data-web-shell-history-item]')
      .filter({ hasText: 'check build output' });
    const deletedRes = mobile.waitForResponse(
      (res) =>
        res.request().method() === 'DELETE' &&
        res.url().includes('/input-history'),
    );
    await pinnedEntryMobile.locator('[data-web-shell-history-more]').click();
    await pinnedEntryMobile.locator('[data-web-shell-history-delete]').click();
    await pinnedEntryMobile
      .locator('[data-web-shell-history-delete-confirm]')
      .click();
    expect((await deletedRes).status()).toBe(200);
    await expect(mobilePanel).not.toContainText('check build output');

    // Daemon persistence reflects ×3 count and deletion.
    const persisted = await fetch(`${daemon.base}/workspace/input-history`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(persisted.status).toBe(200);
    const body = (await persisted.json()) as {
      entries: string[];
      items: Array<{ text: string; count: number; pinned?: boolean }>;
    };
    expect(body.entries).not.toContain('check build output');
    expect(body.items.find((i) => i.text === '处理 CI 报错和评论')?.count).toBe(
      3,
    );
  } finally {
    await desktopContext.close().catch(() => {});
    await mobileContext.close().catch(() => {});
  }
});

test('keeps usage counts for a prompt named __proto__ across a real page reload', async ({
  browser,
  baseURL,
}) => {
  const client = await DaemonSessionClient.createOrAttach(
    new DaemonClient({ baseUrl: daemon.base, token }),
    { workspaceCwd: workspace },
    'desktop-sdk-proto-key',
  );
  const params = new URLSearchParams({
    daemon: daemon.base,
    token,
    sessionId: client.sessionId,
    clientId: 'browser-proto-key',
    cwd: workspace,
  });
  const url = `${baseURL}/e2e/live-input-history-harness.html?${params}`;

  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  try {
    const page = await context.newPage();
    await page.goto(url);
    await expect(editor(page)).toBeEditable();

    // `__proto__` is a legal prompt whose text becomes the metadata key.
    await submit(page, '__proto__');
    await submit(page, '__proto__');

    // A real reload with the history endpoint unreachable forces the counts to
    // come back through localStorage parsing alone: with a reachable daemon the
    // authoritative `items` snapshot would mask any local metadata loss.
    await page.route('**/workspace/input-history*', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({ status: 304, body: '' })
        : route.continue(),
    );
    await page.reload();
    await expect(editor(page)).toBeEditable();
    await submit(page, 'unrelated later prompt');

    await editor(page).click();
    await page.keyboard.press('Control+r');
    const panel = page.locator('[data-web-shell-composer-history-panel]');
    await expect(panel).toBeVisible();

    const protoRow = panel
      .locator('[data-web-shell-history-row]')
      .filter({ hasText: '__proto__' });
    await expect(protoRow).toHaveCount(1);
    await expect(protoRow.locator('[data-web-shell-history-count]')).toHaveText(
      '×2',
    );
  } finally {
    await context.close().catch(() => {});
  }
});
