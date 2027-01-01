/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const contents = 'DO NOT WRITE TO WORKSPACE';

async function openSession(page: Page, state: 'idle' | 'running' | 'external') {
  const external = state === 'external';
  await installMockDaemon(page, createWebShellDaemonScenario());
  await page.route('**/?managed=1*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: (await response.text()).replace(
        '<head>',
        '<head><meta name="qwen-managed-app" content="true">',
      ),
    });
  });
  await page.route('**/managed/boot', (route) =>
    route.fulfill({
      json: {
        mode: 'managed',
        productScope: 'local:drop',
        agentId: 'qwen-code',
        enableWorkspaceBinding: true,
        managedOnly: true,
        localOpsAvailable: false,
      },
    }),
  );
  await page.route('**/v1/personal-workers/**', (route) =>
    route.fulfill({ status: 404 }),
  );
  const workspace = {
    workspaceId: 'project',
    displayName: 'Project',
    state: 'active',
    canCreateSession: true,
    defaultCwdRelative: '.',
  };
  const session = {
    sessionId: 'local',
    title: 'Local task',
    status: 'active',
    workspace: {
      workspaceId: 'project',
      cwdRelative: '.',
      filesSupported: !external,
    },
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastSequence: 0,
    activeTurn:
      state === 'idle' ? undefined : { turnId: 'turn', status: 'running' },
    capabilities: { workspaceTurns: true, inputAttachments: !external },
  };
  const writes: unknown[] = [];
  await page.route('**/api/agent/web-shell/v1/**', (route) => {
    const request = route.request();
    const { pathname, searchParams } = new URL(request.url());
    const path = pathname.split('/v1/')[1];
    const reply = (json: unknown) => route.fulfill({ json });
    switch (path) {
      case 'workspaces/query':
        return reply({
          data: [workspace],
          defaultWorkspace: workspace,
          capabilities: { workspaceBinding: true },
        });
      case 'workspaces/get':
        return reply(workspace);
      case 'sessions/query':
        return reply({ data: [session], hasMore: false });
      case 'sessions/get':
        return reply(session);
      case 'transcript/query':
        return reply({
          items: [],
          events: [],
          coveredSequence: 0,
          hasMore: false,
        });
      case 'events/stream':
        return route.fulfill({ contentType: 'text/event-stream', body: '' });
      case 'workspaces/files/query':
        return reply({
          scopeRevision: 'r1',
          directory: '.',
          entries: [],
          maxUploadBytes: 8388608,
          truncated: false,
        });
      case 'workspaces/files/upload': {
        const name = searchParams.get('path');
        writes.push({
          path,
          sessionId: searchParams.get('sessionId'),
          revision: searchParams.get('expectedScopeRevision'),
          name,
          data: request.postData(),
        });
        return reply({
          path: name,
          uploadId: searchParams.get('uploadId'),
          scopeRevision: 'r1',
          sizeBytes: request.postDataBuffer()?.length,
          sha256: 'a'.repeat(64),
        });
      }
      case 'turns/submit':
      case 'user-messages/command':
        writes.push({ path, ...request.postDataJSON() });
        return reply({ paused: false, messages: [] });
      case 'user-messages/query':
        return reply({ paused: false, messages: [] });
      default:
        return reply({ data: [], hasMore: false, supported: false });
    }
  });
  await page.goto('/?managed=1&lang=en&managedSession=local');
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(editor).toHaveAttribute('contenteditable', 'true');
  await expect(page.locator('[data-web-shell-upload-input]')).toHaveCount(
    external ? 0 : 1,
  );
  await editor.fill('Review this');
  const dialog = page.getByRole('dialog', {
    name: /Add (?:dropped file|\d+ dropped files)/,
  });
  async function dropRaw(
    files = [{ name: 'notes.txt', type: 'text/plain', data: contents }],
  ) {
    await editor.evaluate((element, files) => {
      const dataTransfer = new DataTransfer();
      for (const { name, type, data } of files) {
        const bytes =
          type === 'image/png'
            ? Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0))
            : data;
        dataTransfer.items.add(new File([bytes], name, { type }));
      }
      for (const event of ['dragenter', 'dragover', 'drop']) {
        element.dispatchEvent(
          new DragEvent(event, {
            dataTransfer,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    }, files);
    if (!external) await expect(dialog).toBeVisible();
  }
  async function drop(
    file = { name: 'notes.txt', type: 'text/plain', data: contents },
  ) {
    await dropRaw([file]);
    expect(writes).toEqual([]);
  }
  return { dialog, drop, dropRaw, editor, writes, session };
}

for (const state of ['idle', 'running'] as const) {
  test(`Managed ${state} drop requires an explicit upload choice @smoke`, async ({
    page,
  }) => {
    const { dialog, drop, dropRaw, editor, writes } = await openSession(
      page,
      state,
    );
    await drop();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    await expect(editor).toHaveText('Review this');
    await expect(page.getByTitle('notes.txt', { exact: true })).toHaveCount(0);
    await expect(
      page.locator('[data-web-shell-composer-attachments]'),
    ).toHaveCount(0);
    await drop();
    await dialog.getByRole('button', { name: 'Upload to workspace' }).click();
    await expect
      .poll(() => writes)
      .toEqual([
        {
          path: 'workspaces/files/upload',
          sessionId: 'local',
          revision: 'r1',
          name: 'notes.txt',
          data: contents,
        },
      ]);
    await expect(dialog).toBeHidden();
    await expect(editor).toContainText('notes.txt');
    await dropRaw([{ name: 'again.txt', type: 'text/plain', data: contents }]);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toBeHidden();
    expect(writes).toHaveLength(1);
  });
}

test('Managed keeps every file from one multi-file drop @smoke', async ({
  page,
}) => {
  const { dialog, dropRaw, writes } = await openSession(page, 'idle');
  await dropRaw([
    { name: 'first.txt', type: 'text/plain', data: contents },
    { name: 'second.txt', type: 'text/plain', data: contents },
  ]);
  await expect(dialog).toContainText('first.txt');
  await expect(dialog).toContainText('second.txt');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
  expect(writes).toEqual([]);
});

test('Managed running drop sends a text attachment only through the queue @smoke', async ({
  page,
}) => {
  const { dialog, drop, writes } = await openSession(page, 'running');
  await drop();
  await dialog.getByRole('button', { name: 'Attach to message' }).click();
  await expect(page.getByTitle('notes.txt', { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(() => writes)
    .toMatchObject([
      {
        path: 'user-messages/command',
        sessionId: 'local',
        command: {
          action: 'submit',
          input: [
            { type: 'input_text', text: 'Review this' },
            {
              type: 'input_file',
              name: 'notes.txt',
              mime_type: 'text/plain',
              text: contents,
            },
          ],
        },
      },
    ]);
});

test('Managed rejects unsupported files without losing the draft or falling back to upload @smoke', async ({
  page,
}) => {
  const { dialog, drop, editor, writes } = await openSession(page, 'running');
  await drop({ name: 'doc.pdf', type: 'application/pdf', data: '%PDF' });
  await dialog.getByRole('button', { name: 'Attach to message' }).click();
  const file = page.getByTitle('doc.pdf', { exact: true });
  await expect(file).toBeVisible();
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect(page.getByText(/Use a nonempty UTF-8 text file/)).toBeVisible();
  await expect(file).toBeVisible();
  await expect(editor).toHaveText('Review this');
  expect(writes).toEqual([]);
});

test('Managed EXTERNAL drops do not enable attachments on a text-only queue @smoke', async ({
  page,
}) => {
  const { dialog, drop, editor, writes } = await openSession(page, 'external');
  await drop();
  await expect(dialog).toBeHidden();
  await expect(
    page.locator('[data-web-shell-composer-attachments]'),
  ).toHaveCount(0);
  await expect(editor).toHaveText('Review this');
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect
    .poll(() => writes)
    .toMatchObject([
      {
        path: 'user-messages/command',
        sessionId: 'local',
        command: {
          action: 'submit',
          input: [{ type: 'input_text', text: 'Review this' }],
        },
      },
    ]);
});

test('Managed keeps the draft and attachments when a turn starts and the queue refuses images @smoke', async ({
  page,
}) => {
  const { dialog, drop, editor, writes, session } = await openSession(
    page,
    'idle',
  );
  const attach = dialog.getByRole('button', { name: 'Attach to message' });
  await drop();
  await attach.click();
  const notes = page.getByTitle('notes.txt', { exact: true });
  await expect(notes).toBeVisible();
  await drop({
    name: 'pixel.png',
    type: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  });
  await attach.click();
  const image = page.getByRole('button', { name: 'Remove image' });
  await expect(image).toBeVisible();
  session.activeTurn = { turnId: 'turn', status: 'running' };
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Cancel turn' })).toBeVisible();
  await expect(notes).toBeVisible();
  await expect(image).toBeVisible();
  await page.locator('[data-web-shell-composer-submit]').click();
  await expect(
    page.getByText(
      'Wait for the current Turn to finish before sending images.',
    ),
  ).toBeVisible();
  await expect(editor).toHaveText('Review this');
  await expect(notes).toBeVisible();
  await expect(image).toBeVisible();
  expect(writes).toEqual([]);
});
