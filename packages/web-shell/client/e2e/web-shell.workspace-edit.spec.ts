import { createHash } from 'node:crypto';
import { expect, test, type Page } from './utils/test';
import { mockManagedRightPanelRoutes } from './utils/managedRightPanel';

const sessionId = 'f93698de-8dfc-4a3e-8a31-63ed54055220';
const scopeRevision = 'a'.repeat(64);
const file = { name: 'settings.json', path: 'settings.json', kind: 'file' };
const original = '{"theme":"system"}';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function mockFileHost(page: Page, width: number, theme: string) {
  await page.setViewportSize({ width, height: 844 });
  await mockManagedRightPanelRoutes(page);
  const summary = {
    sessionId,
    title: 'Project settings',
    agentId: 'qwen-code',
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
    lastSequence: 0,
    workspace: {
      workspaceId: 'project',
      cwdRelative: '.',
      contextRevision: 1,
      state: 'ready',
    },
    capabilities: {
      artifacts: true,
      workspaceTurns: true,
      inputAttachments: true,
    },
  };
  await page.route('**/web-shell/v1/sessions/{query,get}', (route) =>
    route.fulfill({
      json: route.request().url().endsWith('/query')
        ? { data: [summary], hasMore: false }
        : summary,
    }),
  );
  let saved = original;
  const saves: string[] = [];
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (
      /^\/(?:workspaces\/[^/]+\/)?(?:file|list|stat)(?:\/|$)/.test(pathname) ||
      /^\/workspaces\/[^/]+\/files(?:\/|$)/.test(pathname)
    )
      errors.push(pathname);
  });
  await page.route('**/web-shell/v1/workspaces/files/**', (route) => {
    const request = route.request();
    const body = request.postDataJSON();
    expect(body.sessionId).toBe(sessionId);
    expect(body).not.toHaveProperty('workspaceId');
    expect(body).not.toHaveProperty('cwdRelative');
    if (request.url().endsWith('/query')) {
      if (body.cursor) {
        expect(body.cursor).toBe('second-page');
        expect(body.expectedScopeRevision).toBe(scopeRevision);
      }
      return route.fulfill({
        json: {
          scopeRevision,
          maxEditBytes: 262144,
          directory: '.',
          entries: body.cursor
            ? [file]
            : [{ kind: 'file', path: 'README.md', name: 'README.md' }],
          truncated: !body.cursor,
          nextCursor: body.cursor ? undefined : 'second-page',
        },
      });
    }
    expect(body.path).toBe(file.path);
    expect(body.expectedScopeRevision).toBe(scopeRevision);
    if (request.url().endsWith('/read')) {
      expect(body.editor).toBe(true);
      return route.fulfill({
        json: {
          scopeRevision,
          path: file.path,
          name: file.name,
          mimeType: 'text/plain',
          text: saved,
          sha256: hash(saved),
          byteLength: Buffer.byteLength(saved),
        },
      });
    }
    expect(request.url()).toMatch(/\/files\/save$/);
    saves.push(body.expectedSha256);
    if (body.expectedSha256 !== hash(saved)) {
      return route.fulfill({
        status: 409,
        json: { error: { code: 'ssh_runtime_file_hash_mismatch' } },
      });
    }
    saved = body.text;
    return route.fulfill({
      json: {
        scopeRevision,
        path: file.path,
        uploadId: body.uploadId,
        sizeBytes: Buffer.byteLength(saved),
        sha256: hash(saved),
      },
    });
  });
  await page.goto(
    `/e2e/fixtures/managed-usability.html?session=${sessionId}&theme=${theme}`,
  );
  await page.getByRole('button', { name: 'Outputs', exact: true }).click();
  await page.getByRole('button', { name: 'Add panel' }).click();
  await page.getByRole('menuitem', { name: /Files/ }).click();
  const browser = page.getByTestId('workspace-file-browser');
  await browser.getByRole('button', { name: /Load more/ }).click();
  return {
    browser,
    saves,
    errors,
    getSaved: () => saved,
    setSaved: (value: string) => {
      saved = value;
    },
  };
}

for (const width of [1440, 390]) {
  test(`Managed Files pages, saves, and protects a conflicting edit at ${width}px @smoke`, async ({
    page,
  }, testInfo) => {
    const theme = width === 390 ? 'dark' : 'light';
    const host = await mockFileHost(page, width, theme);
    const { browser, saves, errors } = host;
    await browser.getByRole('treeitem', { name: file.name }).click();
    await expect(browser).toContainText(original);
    await browser.getByRole('button', { name: /Edit/ }).click();
    const dialog = page
      .getByRole('dialog')
      .filter({ has: page.locator('.cm-content') })
      .last();
    const editor = dialog.locator('.cm-content');
    await expect(editor).toHaveText(original);
    const edited = '{"theme":"light"}';
    await editor.press('ControlOrMeta+a');
    await page.keyboard.insertText(edited);
    await editor.press('Control+s');
    await expect.poll(() => host.getSaved()).toBe(edited);
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(browser).toContainText(edited);
    host.setSaved('{"theme":"dark"}');
    await editor.press('ControlOrMeta+a');
    await page.keyboard.insertText(original);
    const save = dialog.getByRole('button', { name: 'Save' });
    await expect(save).toBeInViewport();
    await save.click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(editor).toHaveText(original);
    expect(saves).toEqual([hash(original), hash(edited)]);
    expect(host.getSaved()).toBe('{"theme":"dark"}');
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`files-${width}.png`) });
  });
}

test('keeps a Managed draft across the narrow layout breakpoint @smoke', async ({
  page,
}) => {
  const host = await mockFileHost(page, 1440, 'light');
  const { browser } = host;
  await browser.getByRole('treeitem', { name: file.name }).click();
  await browser.getByRole('button', { name: /Edit/ }).click();
  const dialog = () =>
    page
      .getByRole('dialog')
      .filter({ has: page.locator('.cm-content') })
      .last();
  const editor = dialog().locator('.cm-content');
  await expect(editor).toHaveText(original);
  const edited = '{"theme":"light"}';
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(edited);
  await expect(dialog().getByRole('button', { name: 'Save' })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(dialog().locator('.cm-content')).toHaveText(edited);
  await page.setViewportSize({ width: 1440, height: 844 });
  await expect(dialog().locator('.cm-content')).toHaveText(edited);
  await expect(dialog().getByText('Unsaved')).toBeVisible();
  await dialog().getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => host.getSaved()).toBe(edited);
  expect(host.saves).toEqual([hash(original)]);
  expect(host.errors).toEqual([]);
});
