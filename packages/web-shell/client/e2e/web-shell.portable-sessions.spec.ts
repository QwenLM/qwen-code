/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import JSZip from 'jszip';
import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

const workspaceCwd = '/tmp/export-project';
const sessionId = 'f56a7560-210a-4be7-b02d-116a46dcd7b9';
const sourceFile = 'ee27c038-9dab-497c-9fee-79d23033b9a6.jsonl';
const targetCwd = '/tmp/import-project';

function nativeHistory(id: string) {
  return Buffer.from(
    JSON.stringify({
      sessionId: id,
      cwd: workspaceCwd,
      timestamp: '2026-12-21T01:00:00.000Z',
      type: 'user',
      version: 'test',
      uuid: 'user',
      parentUuid: null,
      message: { role: 'user', parts: [{ text: 'December report' }] },
    }) + '\n',
  );
}

async function bundle(withFile = false) {
  const bytes = nativeHistory(sessionId);
  const file = Buffer.from('December sales');
  const entry = 'artifacts/workspace/report.md';
  const zip = new JSZip();
  zip.file(
    'manifest.json',
    JSON.stringify({
      format: 'qwen-session',
      version: 1,
      sourceSessionId: sessionId,
      title: 'Original report',
      exportedAt: '2026-12-21T01:00:00.000Z',
      transcript: {
        sizeBytes: bytes.length,
        digest: createHash('sha256').update(bytes).digest('hex'),
      },
      artifactMode: withFile ? 'complete' : 'excluded',
      artifacts: withFile
        ? [
            {
              artifactId: 'report',
              kind: 'file',
              title: 'Report',
              storage: 'workspace',
              status: 'included',
              file: {
                entry,
                relativePath: 'report.md',
                sizeBytes: file.length,
                digest: createHash('sha256').update(file).digest('hex'),
              },
            },
          ]
        : [],
    }),
  );
  zip.file('session.jsonl', bytes);
  if (withFile) zip.file(entry, file, { createFolders: false });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
}

test.beforeEach(async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1240, height: 820 });
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    sessionId,
    capabilities: {
      features: [
        'session_events',
        'session_export',
        'multi_workspace_sessions',
        'workspace_qualified_rest_core',
        'workspace_session_bundle_export_v1',
        'workspace_session_import_v1',
        'workspace_session_bundle_export_files_v1',
        'workspace_session_import_files_v1',
      ],
      workspaces: [
        {
          id: 'a',
          cwd: workspaceCwd,
          primary: true,
          trusted: true,
          workspaceGeneration: 'g1',
        },
        {
          id: 'b',
          cwd: targetCwd,
          primary: false,
          trusted: true,
          workspaceGeneration: 'g2',
        },
      ],
    },
    sessions: [{ sessionId, displayName: 'December report', workspaceCwd }],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${sessionId}?lang=en`);
  await daemon.sse.waitForConnection(sessionId);
  await daemon.sendEvent(replayCompleteEvent({ sessionId, replayedCount: 0 }));
});

test('keeps HTML export and waits for an explicit bundle download', async ({
  page,
}) => {
  const row = page
    .locator('[data-sidebar-shell] [class*="sessionRow"]')
    .filter({ hasText: 'December report' })
    .first();
  await row.hover();
  await row.getByRole('button', { name: 'More actions', exact: true }).click();
  await expect(
    page.getByRole('menuitem', { name: 'Export conversation record' }),
  ).toBeVisible();
  await page
    .getByRole('menuitem', { name: 'Export session', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: 'Export session' });
  await expect(
    dialog.getByRole('button', { name: 'Download ZIP' }),
  ).toBeVisible();
  await expect(
    dialog.getByRole('checkbox', { name: 'Include session files' }),
  ).not.toBeChecked();
  const zip = await bundle();
  await page.route('**/workspaces/a/session/*/bundle?*', async (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get('workspaceGeneration')).toBe('g1');
    expect(url.searchParams.get('includeArtifacts')).toBe('false');
    await route.fulfill({
      contentType: 'application/zip',
      body: zip,
      headers: { 'content-disposition': 'attachment; filename="report.zip"' },
    });
  });
  const download = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Download ZIP' }).click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('report.zip');
  expect(await readFile(await saved.path())).toEqual(zip);
  await expect(dialog.getByText('History exported')).toBeVisible();
});

async function openImport(page: Page) {
  const workspace = page.locator(`[data-sidebar-workspace="${workspaceCwd}"]`);
  await workspace.locator('button[aria-expanded]').first().hover();
  await workspace
    .getByRole('button', { name: 'Workspace actions', exact: true })
    .click();
  await page.getByRole('menuitem', { name: 'Import sessions' }).click();
  return page.getByRole('dialog', { name: 'Import sessions' });
}

test('imports only to the selected workspace and keeps results readable on narrow screens', async ({
  page,
}) => {
  const dialog = await openImport(page);
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: /import-project/ }).click();
  const requests: string[] = [];
  const replacement = '39fccfba-ef28-4b37-a85a-67396723a067';
  await page.route(/\/workspaces\/[^/]+\/session-imports$/, async (route) => {
    const request = route.request();
    expect(new URL(request.url()).pathname).toBe(
      '/workspaces/b/session-imports',
    );
    const data = request.postDataBuffer()?.toString('latin1');
    const filename = data?.match(/filename="([^"]+)"/)?.[1] ?? '';
    requests.push(filename);
    expect(data).toContain('"workspaceGeneration":"g2"');
    expect(data).toContain(`"includeArtifacts":${filename === 'report.zip'}`);
    expect(data).toContain('"idPolicy":"preserve"');
    await route.fulfill({
      json: {
        operationId: request.headers()['idempotency-key'],
        status: 'succeeded',
        sessionId: filename.endsWith('.jsonl')
          ? filename.slice(0, -6)
          : sessionId,
        workspaceId: 'b',
        workspaceCwd: targetCwd,
        artifacts: [],
      },
    });
  });
  await dialog.locator('input[type="file"]').setInputFiles([
    {
      name: 'report.zip',
      mimeType: 'application/zip',
      buffer: await bundle(true),
    },
    {
      name: sourceFile,
      mimeType: 'text/plain',
      buffer: nativeHistory(sourceFile.slice(0, -6)),
    },
    {
      name: 'bad.zip',
      mimeType: 'application/zip',
      buffer: Buffer.from('broken'),
    },
  ]);
  await expect(dialog.getByText('Original report')).toBeVisible();
  const files = dialog.getByRole('checkbox', { name: 'Import session files' });
  await expect(files).not.toBeChecked();
  await expect(
    dialog.getByRole('checkbox', { name: 'Generate new session IDs' }),
  ).not.toBeChecked();
  await page.setViewportSize({ width: 365, height: 710 });
  await files.check();
  await expect(dialog.getByText(/Stop if a file already exists/)).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByRole('button', { name: 'Import sessions' }),
  ).toBeInViewport();
  await dialog.getByRole('button', { name: 'Import sessions' }).click();
  await expect(
    dialog.getByRole('button', { name: 'Open session' }),
  ).toHaveCount(2);
  expect(requests).toEqual(['report.zip', sourceFile]);
  await expect(dialog.getByText('bad.zip')).toBeVisible();
  expect(
    await dialog.evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  await dialog.getByLabel('Choose a replacement file').setInputFiles({
    name: replacement + '.jsonl',
    mimeType: 'text/plain',
    buffer: nativeHistory(replacement),
  });
  await dialog
    .getByRole('button', { name: 'Retry ' + replacement + '.jsonl' })
    .click();
  await expect(
    dialog.getByRole('button', { name: 'Open session' }),
  ).toHaveCount(3);
  expect(requests).toEqual(['report.zip', sourceFile, replacement + '.jsonl']);
});

test('replaces a rejected ZIP with a fresh operation and file choice', async ({
  page,
}) => {
  const keys: string[] = [];
  const zip = await bundle(true);
  await page.route(/\/workspaces\/a\/session-imports$/, async (route) => {
    const operationId = route.request().headers()['idempotency-key'];
    keys.push(operationId);
    expect(route.request().postData()).toContain(
      `"includeArtifacts":${keys.length === 1}`,
    );
    if (keys.length === 1) {
      await route.fulfill({
        status: 422,
        json: { code: 'invalid_session_bundle', error: 'Broken ZIP' },
      });
      return;
    }
    await route.fulfill({
      json: {
        operationId,
        status: 'succeeded',
        sessionId: keys.length === 2 ? sourceFile.slice(0, -6) : sessionId,
        workspaceId: 'a',
        workspaceCwd,
        artifacts: [],
      },
    });
  });
  const dialog = await openImport(page);
  const file = { name: 'report.zip', mimeType: 'application/zip', buffer: zip };
  await dialog.locator('input[type="file"]').setInputFiles([
    { ...file, buffer: zip.subarray(0, -22) },
    {
      name: sourceFile,
      mimeType: 'text/plain',
      buffer: nativeHistory(sourceFile.slice(0, -6)),
    },
  ]);
  await expect(dialog.getByText('Original report')).toBeVisible();
  const files = dialog.getByRole('checkbox', { name: 'Import session files' });
  await files.check();
  await dialog.getByRole('button', { name: 'Import sessions' }).click();
  await expect(dialog.getByText('Broken ZIP')).toBeVisible();
  const open = dialog.getByRole('button', { name: 'Open session' });
  await expect(open).toHaveCount(1);
  await dialog.getByLabel('Choose a replacement file').setInputFiles(file);
  await expect(files).toBeVisible();
  await expect(files).not.toBeChecked();
  await dialog.getByRole('button', { name: 'Retry report.zip' }).click();
  await expect(open).toHaveCount(2);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(3);
});

test('checks an unconfirmed import when reopened without reloading the page', async ({
  page,
}) => {
  const uploads: string[] = [];
  const lookups: string[] = [];
  await page.route(/\/workspaces\/a\/session-imports$/, async (route) => {
    uploads.push(route.request().headers()['idempotency-key']);
    await route.fulfill({ status: 503, json: { error: 'Response lost' } });
  });
  await page.route(
    /\/workspaces\/a\/session-imports\/[^/]+$/,
    async (route) => {
      const operationId = new URL(route.request().url()).pathname
        .split('/')
        .at(-1)!;
      lookups.push(operationId);
      if (lookups.length === 1) {
        await route.fulfill({ status: 503, json: { error: 'Offline' } });
        return;
      }
      await route.fulfill({
        json: {
          operationId,
          status: 'succeeded',
          sessionId,
          workspaceId: 'a',
          workspaceCwd,
          artifacts: [],
        },
      });
    },
  );
  const dialog = await openImport(page);
  await dialog.locator('input[type="file"]').setInputFiles({
    name: sourceFile,
    mimeType: 'text/plain',
    buffer: nativeHistory(sourceFile.slice(0, -6)),
  });
  await dialog
    .getByRole('checkbox', { name: 'Generate new session IDs' })
    .check();
  await dialog.getByRole('button', { name: 'Import sessions' }).click();
  await expect(dialog.getByText(/Could not confirm import/)).toBeVisible();
  expect(lookups).toEqual([uploads[0]]);
  await dialog
    .getByRole('button', { name: 'close', exact: true })
    .last()
    .click();
  await expect(dialog).toBeHidden();
  const reopened = await openImport(page);
  await expect(
    reopened.getByRole('button', { name: 'Open session' }),
  ).toBeVisible();
  expect(uploads).toHaveLength(1);
  // Strict Mode can repeat the lookup when the dialog mounts.
  expect(lookups.length).toBeGreaterThan(1);
  expect(new Set(lookups)).toEqual(new Set(uploads));
});
