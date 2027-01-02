/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import ExcelJS from 'exceljs';
import { expect, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

export const controlledName =
  'control-\u202e\u0001\u001b[31m\u00ad\u2060\u{e0041}file.ts';
export const controlledDirectory = 'folder-\u202e\u0001';

// UI integration uses a simulated daemon; it does not verify filesystem or Git operations.
export async function openFiles(
  page: Page,
  baseURL: string,
  workspaceCwd = '/tmp/qwen-web-shell-e2e',
  afterOpen?: () => Promise<void>,
  primary = true,
  creationEnabled = false,
  deletionEnabled = false,
  uploadEnabled = false,
  fileDeletionEnabled = false,
) {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd,
    capabilities: {
      workspaceCwd: primary ? workspaceCwd : '/tmp/primary',
      workspaces: [
        {
          id: 'files-workspace',
          cwd: workspaceCwd,
          primary,
          trusted: true,
        },
      ],
    },
    events: [
      userTextEvent('Browse the workspace.', { id: 1 }),
      assistantTextEvent('Workspace ready.', { id: 2 }),
      turnCompleteEvent('files-ready', { id: 3 }),
    ],
  });
  if (
    creationEnabled ||
    deletionEnabled ||
    uploadEnabled ||
    fileDeletionEnabled
  )
    scenario.capabilities.features.push(
      ...(creationEnabled
        ? ['workspace_file_write', 'workspace_directory_create']
        : []),
      ...(deletionEnabled ? ['workspace_directory_delete'] : []),
      ...(fileDeletionEnabled ? ['workspace_file_delete'] : []),
      ...(uploadEnabled ? ['workspace_file_upload'] : []),
      'workspace_qualified_rest_core',
    );
  await page.setViewportSize({ width: 1600, height: 1000 });
  await installMockDaemon(page, scenario, { baseURL });
  const contents: Record<string, string> = {
    [controlledName]: 'export const originalPath = true;',
    'control-file.ts': 'export const ordinaryPath = true;',
    'notes  draft.md': '# Two spaces',
    [`${controlledDirectory}/child.ts`]: 'export const nestedOriginal = true;',
    'unsupported.lean': 'def unsupported := 42',
    'README.md':
      '# Workspace guide\n\nA rendered **Markdown** document.\n\n- Browse files\n- Read source\n',
    'src/app.ts':
      'export const greeting: string = "Hello, files";\nconsole.log(greeting);\n',
    'index.html': '<h1>Workspace HTML</h1>',
    'broken/recovered.ts': 'export const recovered = true;',
    'src/guide.md': '# Nested guide\n\nA nested document.\n',
    'notes draft.md': '# Draft notes',
    'src/large.ts': Array.from(
      { length: 1500 },
      (_, index) => `export const large${index} = "${'x'.repeat(750)}";`,
    ).join('\n'),
    'src/long.ts': Array.from(
      { length: 5000 },
      (_, index) => `export const line${index} = ${index};`,
    ).join('\n'),
  };
  const deepFolders = Array.from(
    { length: 14 },
    (_, index) => `level-${index}`,
  );
  const deepFile = 'a-long-filename-that-must-stay-readable-at-deep-levels.ts';
  contents[`deep/${deepFolders.join('/')}/${deepFile}`] =
    'export const deep = true;';
  const buffers = Object.fromEntries(
    Object.entries(contents).map(([path, content]) => [
      path,
      Buffer.from(content),
    ]),
  );
  buffers['image.png'] = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSxkAAAAASUVORK5CYII=',
    'base64',
  );
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Summary');
  sheet.addRow(['Files workbook', 42]);
  buffers['report.xlsx'] = Buffer.from(await workbook.xlsx.writeBuffer());
  const directoryReads: string[] = [];
  const byteReads: string[] = [];
  const contentReads: string[] = [];
  let rootUpdated = false;
  let failedReads = 0;
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.searchParams.get('path') ?? '';
    if (/\/(?:stat|file(?:\/bytes)?)$/.test(url.pathname))
      contentReads.push(url.pathname);
    if (/^(?:\/workspaces\/[^/]+)?\/list$/.test(url.pathname)) {
      directoryReads.push(`${url.pathname}?path=${path}`);
      if (!path) {
        await route.fulfill({
          status: 400,
          json: { error: 'path query parameter is required' },
        });
        return;
      }
      if (path === 'broken' && failedReads++ === 0) {
        await route.fulfill({
          status: 500,
          json: { error: 'Directory temporarily unavailable' },
        });
        return;
      }
      const entries =
        path === '.'
          ? [
              { name: 'src', kind: 'directory', ignored: false },
              { name: controlledDirectory, kind: 'directory', ignored: false },
              { name: 'deep', kind: 'directory', ignored: false },
              { name: 'empty', kind: 'directory', ignored: false },
              { name: 'broken', kind: 'directory', ignored: false },
              { name: 'linked', kind: 'symlink', ignored: false },
              { name: 'README.md', kind: 'file', ignored: false },
              { name: 'index.html', kind: 'file', ignored: false },
              { name: 'image.png', kind: 'file', ignored: false },
              { name: 'report.xlsx', kind: 'file', ignored: false },
              { name: 'legacy.xls', kind: 'file', ignored: false },
              { name: 'notes draft.md', kind: 'file', ignored: false },
              { name: 'notes  draft.md', kind: 'file', ignored: false },
              { name: controlledName, kind: 'file', ignored: false },
              { name: 'control-file.ts', kind: 'file', ignored: false },
              { name: 'unsupported.lean', kind: 'file', ignored: false },
              ...(rootUpdated
                ? [{ name: 'new.txt', kind: 'file', ignored: false }]
                : []),
            ]
          : path === 'src'
            ? [
                ...Array.from({ length: 30 }, (_, index) => ({
                  name: `folder-${String(index).padStart(2, '0')}`,
                  kind: 'directory',
                  ignored: false,
                })),
                { name: 'app.ts', kind: 'file', ignored: false },
                { name: 'guide.md', kind: 'file', ignored: false },
                { name: 'long.ts', kind: 'file', ignored: false },
                { name: 'large.ts', kind: 'file', ignored: false },
              ]
            : path === 'broken'
              ? [{ name: 'recovered.ts', kind: 'file', ignored: false }]
              : path === 'deep' || path.startsWith('deep/')
                ? [
                    {
                      name: deepFolders[path.split('/').length - 1] ?? deepFile,
                      kind:
                        path.split('/').length <= deepFolders.length
                          ? 'directory'
                          : 'file',
                      ignored: false,
                    },
                  ]
                : path === controlledDirectory
                  ? [{ name: 'child.ts', kind: 'file', ignored: false }]
                  : [];
      await route.fulfill({
        json: { kind: 'list', path, entries, truncated: path === '.' },
      });
      return;
    }
    if (/^(?:\/workspaces\/[^/]+)?\/stat$/.test(url.pathname)) {
      await route.fulfill({
        json: {
          kind: 'stat',
          path,
          type: 'file',
          sizeBytes: buffers[path]?.length ?? 0,
          modifiedMs: 1,
        },
      });
      return;
    }
    if (/^(?:\/workspaces\/[^/]+)?\/file\/bytes$/.test(url.pathname)) {
      byteReads.push(`${url.pathname}?path=${path}`);
      const buffer = buffers[path];
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const chunk = buffer?.subarray(
        offset,
        offset + Number(url.searchParams.get('maxBytes') ?? buffer.length),
      );
      await route.fulfill(
        buffer
          ? {
              json: {
                path,
                contentBase64: chunk!.toString('base64'),
                offset,
                returnedBytes: chunk!.length,
                sizeBytes: buffer.length,
              },
            }
          : { status: 404, json: { error: 'No such file' } },
      );
      return;
    }
    if (/^(?:\/workspaces\/[^/]+)?\/file$/.test(url.pathname)) {
      const content = contents[path];
      await route.fulfill(
        content === undefined
          ? { status: 404, json: { error: 'No such file' } }
          : {
              json: {
                kind: 'file',
                path,
                content: buffers[path]!.subarray(
                  0,
                  Number(
                    url.searchParams.get('maxBytes') ?? buffers[path]!.length,
                  ),
                ).toString('utf8'),
                encoding: 'utf-8',
                truncated:
                  buffers[path]!.length >
                  Number(
                    url.searchParams.get('maxBytes') ?? buffers[path]!.length,
                  ),
                sizeBytes: buffers[path]!.length,
              },
            },
      );
      return;
    }
    await route.fallback();
  });
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await expect(
    page.getByText('Workspace ready.', { exact: true }),
  ).toBeVisible();
  await page.getByTestId('chat-header-workspace').click();
  await afterOpen?.();
  const browser = page.getByTestId('workspace-file-browser');
  await expect(
    browser.getByRole('treeitem', { name: 'README.md', exact: true }),
  ).toBeVisible();
  await expect(browser.getByTestId('workspace-file-content')).toBeHidden();
  await expect(browser.getByRole('separator')).toBeHidden();
  const initialTreeBox = (await browser
    .getByTestId('workspace-file-sidebar')
    .boundingBox())!;
  const initialBrowserBox = (await browser.boundingBox())!;
  expect(initialTreeBox.width).toBeCloseTo(initialBrowserBox.width, 0);
  return {
    browser,
    directoryReads,
    byteReads,
    contentReads,
    scenario,
    addRootFile: () => {
      rootUpdated = true;
    },
  };
}
