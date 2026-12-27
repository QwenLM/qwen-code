/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page, type TestInfo } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

async function openLocalFiles(page: Page, testInfo: TestInfo, language = 'en') {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/qwen-local-files-toast-e2e',
    capabilities: {
      features: [
        'session_events',
        'session_source_metadata',
        'workspace_settings',
        'client_mcp_over_ws',
      ],
      workspaces: [
        {
          id: 'project',
          cwd: '/tmp/qwen-local-files-toast-e2e',
          primary: true,
          trusted: true,
        },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  let attachmentUploadCount = 0;
  let registrations = 0;
  await page.route(/\/session\/[^/]+\/attachments(?:\?|$)/, async (route) => {
    attachmentUploadCount += 1;
    await route.abort();
  });
  await page.routeWebSocket(/\/acp(?:\?|$)/, (socket) => {
    socket.onMessage((message) => {
      const frame = JSON.parse(message.toString());
      if (frame.method === 'initialize') {
        socket.send(
          JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: {} }),
        );
      } else if (frame.type === 'mcp_register') {
        registrations++;
        socket.send(
          JSON.stringify({
            type: 'mcp_registered',
            server: 'local-files',
            toolCount: 4,
          }),
        );
      }
    });
  });

  // Restore a "persisted" grant whose permission has fallen back to prompt.
  // The mock handles cannot be structured-cloned. Keep real IDB transactions.
  await page.addInitScript(() => {
    const makeFileHandle = (name: string, content: string) => {
      const file = {
        kind: 'file',
        name,
        size: content.length,
        lastModified: 1_700_000_000_000,
        type: 'text/plain',
        text: async () => content,
        arrayBuffer: async () => new TextEncoder().encode(content).buffer,
      };
      return {
        kind: 'file',
        name,
        getFile: async () => file,
        createWritable: async () => {
          throw new Error('not used');
        },
      };
    };
    const readmeHandle = makeFileHandle(
      'README.md',
      'export const localOnly = true;\n',
    );
    const appHandle = makeFileHandle('app.ts', 'export const nested = 1;\n');
    const srcDirHandle = {
      kind: 'directory',
      name: 'src',
      async *values() {
        yield appHandle;
      },
      getFileHandle: async (name: string) => {
        if (name === 'app.ts') return appHandle;
        throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      },
      getDirectoryHandle: async () => {
        throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      },
    };
    const fakeHandle = {
      kind: 'directory',
      name: 'persisted-dir',
      async isSameEntry(other: unknown) {
        return other === this;
      },
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'granted',
      async *values() {
        yield srcDirHandle;
        yield readmeHandle;
        for (let i = 0; i < 40; i++)
          yield makeFileHandle(`file${i}.txt`, 'text');
      },
      getFileHandle: async (name: string) => {
        if (name === 'README.md') return readmeHandle;
        throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      },
      getDirectoryHandle: async (name: string) => {
        if (name === 'src') return srcDirHandle;
        throw Object.assign(new Error('not found'), { name: 'NotFoundError' });
      },
    };
    const otherReadme = makeFileHandle('README.md', 'Second directory');
    Object.defineProperty(window, 'showDirectoryPicker', {
      value: async () => ({
        ...fakeHandle,
        queryPermission: async () => 'granted',
        getFileHandle: async () => otherReadme,
        async *values() {
          yield otherReadme;
        },
      }),
    });
    let stored = fakeHandle;
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'handles' && key === 'directory') {
        stored = value as typeof fakeHandle;
        return origPut.call(this, stored.name, key);
      }
      return origPut.call(this, value, key);
    };
    const origGet = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function (
      ...args: Parameters<typeof origGet>
    ) {
      const req = origGet.apply(this, args);
      try {
        if (
          this.name === 'handles' &&
          String(args[0]).indexOf('directory') === 0
        ) {
          Object.defineProperty(req, 'result', {
            get: () => stored,
            configurable: true,
          });
        }
      } catch {
        // Leave unrelated stores untouched.
      }
      return req;
    };
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/?language=${language}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();
  return {
    daemon,
    attachmentUploads: () => attachmentUploadCount,
    registrations: () => registrations,
    chip: page.locator('[data-web-shell-local-files-chip]'),
    panel: page.locator('[data-web-shell-local-files-panel]'),
    editor: page.locator('[contenteditable=true]:visible').first(),
  };
}

test('local files needs-gesture grant raises a one-time toast on restore', async ({
  page,
}, testInfo) => {
  const { daemon, attachmentUploads, chip, panel, editor } =
    await openLocalFiles(page, testInfo);
  // The toast must appear on its own (no popover interaction) and name the grant.
  const toast = page.locator('[data-web-shell-toast]', {
    hasText: 'persisted-dir',
  });
  await expect(toast).toBeVisible({ timeout: 20_000 });
  await expect(toast).toContainText('reconnected');
  await expect(toast).toHaveCount(1);
  await page.getByText('E2E Harness Session', { exact: true }).first().click();

  await expect(chip).toContainText('persisted-dir');
  await expect(chip).toContainText('Reconnect to continue');
  await chip.click();
  await expect(
    page.getByRole('button', { name: 'Reconnect', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-web-shell-local-files-panel]')).toHaveCount(
    0,
  );

  // The trigger reflects needs-gesture with the warning-token dot, and the
  // panel offers Reconnect — the state the toast is announcing.
  const more = page.getByRole('button', { name: 'More', exact: true });
  if (await more.count()) {
    await more.click();
  }
  const trigger = page.getByRole('button', {
    name: 'Local files',
    exact: true,
  });
  await expect(trigger).toBeVisible({ timeout: 15_000 });
  await expect(
    trigger.locator('span[class*="var(--warning-color)"]'),
  ).toHaveCount(1);
  await trigger.click();
  await expect(panel.getByRole('button', { name: 'Reconnect' })).toBeVisible({
    timeout: 15_000,
  });

  await page.screenshot({
    path: testInfo.outputPath('local-files-needs-gesture-toast.png'),
    fullPage: false,
  });

  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.getByText('E2E Harness Session', { exact: true }).first().click();
  await chip.click();
  await panel.getByRole('button', { name: 'Reconnect' }).click();
  await expect(chip).toContainText('Connected');
  await page.keyboard.press('Escape');
  await chip.click();
  await panel.getByRole('button', { name: 'Browse local files' }).click();
  const browser = page.getByRole('dialog', { name: 'Browse local files' });
  await expect(browser).toContainText('README.md');
  await browser.getByRole('button', { name: 'src', exact: true }).click();
  await expect(browser).toContainText('app.ts');
  await browser.getByRole('button', { name: 'README.md' }).click();
  await expect(browser).toContainText('export const localOnly = true;');
  await browser.getByRole('button', { name: 'Reference' }).click();
  await expect(page.locator('[data-web-shell-composer-tag]')).toContainText(
    'persisted-dir/README.md · On device',
  );
  // Local references must not create a duplicate folded-paste attachment card.
  await expect(page.getByText('Show inline')).toHaveCount(0);

  await expect(editor).toBeFocused();
  await editor.click();
  await page.keyboard.type('@local-files/app');
  const localOption = page.getByText('persisted-dir/src/app.ts · On device');
  await expect(localOption).toBeVisible({ timeout: 10_000 });
  await localOption.click();
  await page.keyboard.insertText('Draft: ');
  await chip.click();
  const prompt = 'Draft a README for the connected local directory.';
  await panel.getByRole('button', { name: prompt }).click();
  await expect(editor).toContainText(`Draft: ${prompt}`);
  await expect(editor).toBeFocused();
  expect(daemon.promptRequests()).toHaveLength(0);

  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  const request = daemon.promptRequests()[0]!.body as {
    prompt?: Array<Record<string, unknown>>;
    _meta?: { inputAnnotations?: Array<Record<string, unknown>> };
  };
  expect(attachmentUploads()).toBe(0);
  expect(JSON.stringify(request.prompt)).toContain('@local-files/README.md');
  expect(JSON.stringify(request.prompt)).toContain('@local-files/src/app.ts');
  expect(request._meta?.inputAnnotations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        reference: expect.objectContaining({
          metadata: expect.objectContaining({
            localFile: expect.objectContaining({
              source: 'local-device',
              path: 'README.md',
            }),
          }),
        }),
      }),
      expect.objectContaining({
        reference: expect.objectContaining({
          metadata: expect.objectContaining({
            localFile: expect.objectContaining({
              source: 'local-device',
              path: 'src/app.ts',
            }),
          }),
        }),
      }),
    ]),
  );
  await chip.click();
  await panel.getByRole('button', { name: 'Disconnect' }).click();
  await expect(chip).toHaveCount(0);
});

test('long listings leave preview actions usable and changing grants invalidates the draft reference', async ({
  page,
}, testInfo) => {
  const { daemon, chip, panel, editor, registrations } = await openLocalFiles(
    page,
    testInfo,
  );
  await page.getByText('E2E Harness Session', { exact: true }).first().click();
  await chip.click();
  await panel.getByRole('button', { name: 'Reconnect' }).click();
  await expect(chip).toContainText('Connected');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 844 });
  const browser = page.getByRole('dialog', { name: 'Browse local files' });
  const browse = async () => {
    await chip.click();
    await panel.getByRole('button', { name: 'Browse local files' }).click();
    await browser.getByRole('button', { name: 'README.md' }).click();
  };
  await browse();
  await expect(browser.locator('pre')).toBeInViewport();
  await expect(
    browser.getByRole('button', { name: 'Copy path' }),
  ).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(chip).toBeFocused();
  await browse();
  await browser.getByRole('button', { name: 'Reference' }).click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await editor.click();
  await page.keyboard.insertText('Keep this draft');
  await chip.click();
  await panel.getByRole('button', { name: 'Change directory' }).click();
  await expect.poll(registrations).toBe(2);
  await expect(chip).toContainText('Connected');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await browse();
  await expect(browser.locator('pre')).toHaveText('Second directory');
  await browser.getByRole('button', { name: 'Close file browser' }).click();
  await expect(chip).toBeFocused();
  const send = page.getByRole('button', { name: 'Send message', exact: true });
  await send.click();
  await expect(
    page.getByText(/A local file reference is no longer connected/),
  ).toBeVisible();
  await expect(editor).toContainText('Keep this draft');
  expect(daemon.promptRequests()).toHaveLength(0);
  await page.locator('[data-web-shell-composer-tag] button').click();
  await browse();
  await browser.getByRole('button', { name: 'Reference' }).click();
  await send.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
});

for (const [language, reconnect, connected] of [
  ['zh-CN', '重新连接', '已连接'],
  ['ja', '再接続', '接続済み'],
] as const) {
  test(`typed local file prefixes use the device in ${language}`, async ({
    page,
  }, testInfo) => {
    const { chip, panel, editor } = await openLocalFiles(
      page,
      testInfo,
      language,
    );
    await page
      .getByText('E2E Harness Session', { exact: true })
      .first()
      .click();
    await chip.click();
    await panel.getByRole('button', { name: reconnect, exact: true }).click();
    await expect(chip).toContainText(connected);
    await page.keyboard.press('Escape');
    await editor.click();
    for (const prefix of ['@local/', '@local-files/']) {
      await page.keyboard.type(`${prefix}app`);
      await page
        .getByRole('option')
        .filter({ hasText: 'persisted-dir/src/app.ts' })
        .click();
    }
    await expect(
      editor.getByText(/persisted-dir\/src\/app\.ts · /),
    ).toHaveCount(2);
  });
}
