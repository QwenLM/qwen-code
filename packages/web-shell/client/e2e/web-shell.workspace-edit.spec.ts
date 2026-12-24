import { createHash } from 'node:crypto';
import { expect, test, type Page } from './utils/test';
import { mockManagedRightPanelRoutes } from './utils/managedRightPanel';
const sessionId = 'f93698de-8dfc-4a3e-8a31-63ed54055220';
const scopeRevision = 'a'.repeat(64);
const file = { name: 'settings.json', path: 'settings.json', kind: 'file' };
const original = '{"theme":"system"}';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const dialogOf = (page: Page) =>
  page
    .getByRole('dialog')
    .filter({ has: page.locator('.cm-content') })
    .last();
const fileReceipt = (
  uploadId: string,
  value: string,
  state?: 'pending' | 'completed',
) => ({
  scopeRevision,
  path: file.path,
  uploadId,
  sizeBytes: Buffer.byteLength(value),
  sha256: hash(value),
  ...(state && { state }),
});
async function replaceText(
  page: Page,
  dialog: ReturnType<typeof dialogOf>,
  text: string,
) {
  const editor = dialog.locator('.cm-content');
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  return editor;
}
async function openEditor(
  page: Page,
  host: Awaited<ReturnType<typeof mockFileHost>>,
) {
  await host.browser.getByRole('treeitem', { name: file.name }).click();
  await host.browser.getByRole('button', { name: /Edit/ }).click();
  const dialog = dialogOf(page);
  const editor = dialog.locator('.cm-content');
  await expect(editor).toHaveText(original);
  return { dialog, editor };
}
async function mockFileHost(
  page: Page,
  width: number,
  theme: string,
  options: { pendingFirstSave?: boolean } = {},
) {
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
  const saveBodies: Array<{
    uploadId: string;
    expectedSha256: string;
    text: string;
  }> = [];
  const uploadQueries: string[] = [];
  const reads: string[] = [];
  let pendingUpload:
    | { uploadId: string; text: string; committed: boolean }
    | undefined;
  let usedPendingSave = false;
  const errors: string[] = [];
  const json = (
    route: Parameters<Parameters<Page['route']>[1]>[0],
    body: unknown,
    status?: number,
  ) => route.fulfill({ ...(status && { status }), json: body });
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
    if (request.url().endsWith('/uploads/query')) {
      const upload = pendingUpload;
      if (!upload || upload.uploadId !== body.uploadId)
        return json(route, { error: { code: 'not_found' } }, 404);
      uploadQueries.push(body.uploadId);
      const state = upload.committed ? 'completed' : 'pending';
      if (!upload.committed) {
        upload.committed = true;
        saved = upload.text;
      }
      return json(route, fileReceipt(upload.uploadId, upload.text, state));
    }
    expect(body.sessionId).toBe(sessionId);
    expect(body).not.toHaveProperty('workspaceId');
    expect(body).not.toHaveProperty('cwdRelative');
    if (request.url().endsWith('/query')) {
      if (body.cursor) {
        expect(body.cursor).toBe('second-page');
        expect(body.expectedScopeRevision).toBe(scopeRevision);
      }
      return json(route, {
        scopeRevision,
        maxEditBytes: 262144,
        directory: '.',
        entries: body.cursor
          ? [file]
          : [{ kind: 'file', path: 'README.md', name: 'README.md' }],
        truncated: !body.cursor,
        nextCursor: body.cursor ? undefined : 'second-page',
      });
    }
    expect(body.path).toBe(file.path);
    expect(body.expectedScopeRevision).toBe(scopeRevision);
    if (request.url().endsWith('/read')) {
      reads.push(body.path);
      expect(body.editor).toBe(true);
      return json(route, {
        scopeRevision,
        path: file.path,
        name: file.name,
        mimeType: 'text/plain',
        text: saved,
        sha256: hash(saved),
        byteLength: Buffer.byteLength(saved),
      });
    }
    expect(request.url()).toMatch(/\/files\/save$/);
    saves.push(body.expectedSha256);
    saveBodies.push(body);
    if (options.pendingFirstSave && !usedPendingSave) {
      usedPendingSave = true;
      pendingUpload = {
        uploadId: body.uploadId,
        text: body.text,
        committed: false,
      };
      return json(route, { error: { code: 'workspace_upload_pending' } }, 503);
    }
    if (body.expectedSha256 !== hash(saved))
      return json(
        route,
        { error: { code: 'ssh_runtime_file_hash_mismatch' } },
        409,
      );
    saved = body.text;
    return json(route, fileReceipt(body.uploadId, saved));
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
    saveBodies,
    uploadQueries,
    reads,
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
    const host = await mockFileHost(
      page,
      width,
      width === 390 ? 'dark' : 'light',
    );
    const { browser, saves, errors } = host;
    await browser.getByRole('treeitem', { name: file.name }).click();
    await expect(browser).toContainText(original);
    const { dialog, editor } = await openEditor(page, host);
    const edited = '{"theme":"light"}';
    await replaceText(page, dialog, edited);
    await editor.press('Control+s');
    await expect.poll(() => host.getSaved()).toBe(edited);
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
    await expect(browser).toContainText(edited);
    host.setSaved('{"theme":"dark"}');
    await replaceText(page, dialog, original);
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
test('keeps a pending save id and confirms it across a layout breakpoint @smoke', async ({
  page,
}) => {
  const host = await mockFileHost(page, 1440, 'light', {
    pendingFirstSave: true,
  });
  const { dialog, editor } = await openEditor(page, host);
  const draftA = '{"theme":"light"}';
  await replaceText(page, dialog, draftA);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  expect(host.saveBodies).toHaveLength(1);
  expect(host.uploadQueries).toEqual([host.saveBodies[0].uploadId]);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(editor).toHaveText(draftA);
  await page.setViewportSize({ width: 1440, height: 844 });
  await expect(editor).toHaveText(draftA);
  const save = dialog.getByRole('button', { name: 'Save' });
  await expect(save).toBeEnabled();
  await save.click();
  await expect(save).toBeDisabled();
  expect(host.saveBodies).toHaveLength(1);
  expect(host.uploadQueries).toEqual(
    Array(2).fill(host.saveBodies[0].uploadId),
  );
  expect(host.saves).toEqual([hash(original)]);
  expect(host.getSaved()).toBe(draftA);
  expect(host.errors).toEqual([]);
});
test('keeps an unconfirmed save protected after undo and saves the undo explicitly @smoke', async ({
  page,
}) => {
  const host = await mockFileHost(page, 1440, 'light', {
    pendingFirstSave: true,
  });
  const { dialog, editor } = await openEditor(page, host);
  const draftA = '{"theme":"light"}';
  await replaceText(page, dialog, draftA);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await dialog.getByRole('button', { name: 'Undo' }).click();
  await expect(editor).toHaveText(original);
  await expect(dialog.getByText('Unsaved')).toBeVisible();
  const save = dialog.getByRole('button', { name: 'Save' });
  await expect(save).toBeEnabled();
  await dialog.getByRole('button', { name: 'Close' }).click();
  await expect(page.getByRole('alertdialog')).toContainText(
    'Discard unsaved changes and close?',
  );
  await page
    .getByRole('alertdialog')
    .getByRole('button', { name: 'Cancel' })
    .click();
  await save.click();
  await expect.poll(() => host.uploadQueries.length).toBe(2);
  await expect(editor).toHaveText(original);
  await expect(save).toBeEnabled();
  expect(host.getSaved()).toBe(draftA);
  await save.click();
  await expect(save).toBeDisabled();
  expect(host.saveBodies).toHaveLength(2);
  expect(host.saveBodies[1]).toMatchObject({
    expectedSha256: hash(draftA),
    text: original,
  });
  expect(host.saveBodies[1].uploadId).not.toBe(host.saveBodies[0].uploadId);
  expect(host.getSaved()).toBe(original);
  expect(host.errors).toEqual([]);
});
test('advances the baseline after confirming an older draft before saving continued edits @smoke', async ({
  page,
}) => {
  const host = await mockFileHost(page, 1440, 'light', {
    pendingFirstSave: true,
  });
  const { dialog, editor } = await openEditor(page, host);
  const draftA = '{"theme":"light"}';
  const draftB = '{"theme":"dark"}';
  await replaceText(page, dialog, draftA);
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toBeVisible();
  await replaceText(page, dialog, draftB);
  const save = dialog.getByRole('button', { name: 'Save' });
  await save.click();
  await expect.poll(() => host.uploadQueries.length).toBe(2);
  await expect(editor).toHaveText(draftB);
  await expect(save).toBeEnabled();
  await expect(dialog.getByRole('alert')).toContainText(
    'Could not confirm the save',
  );
  expect(host.saveBodies).toHaveLength(1);
  expect(host.getSaved()).toBe(draftA);
  await save.click();
  await expect(save).toBeDisabled();
  expect(host.saveBodies).toHaveLength(2);
  expect(host.saveBodies[1]).toMatchObject({
    expectedSha256: hash(draftA),
    text: draftB,
  });
  expect(host.saveBodies[1].uploadId).not.toBe(host.saveBodies[0].uploadId);
  expect(host.getSaved()).toBe(draftB);
  expect(host.errors).toEqual([]);
});
test('keeps a Managed draft and reloads its preview across the narrow layout breakpoint @smoke', async ({
  page,
}) => {
  const host = await mockFileHost(page, 1440, 'light');
  const { dialog, editor } = await openEditor(page, host);
  const edited = '{"theme":"light"}';
  await replaceText(page, dialog, edited);
  await expect(dialog.getByRole('button', { name: 'Save' })).toBeEnabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(editor).toHaveText(edited);
  await page.setViewportSize({ width: 1440, height: 844 });
  await expect(editor).toHaveText(edited);
  await expect(dialog.getByText('Unsaved')).toBeVisible();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => host.getSaved()).toBe(edited);
  expect(host.saves).toEqual([hash(original)]);
  expect(host.errors).toEqual([]);
  const readsBefore = host.reads.length;
  await dialog.getByRole('button', { name: 'Close' }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(200);
  await page.setViewportSize({ width: 1440, height: 844 });
  await expect(host.browser).toContainText(edited);
  await expect.poll(() => host.reads.length).toBeGreaterThan(readsBefore);
});
