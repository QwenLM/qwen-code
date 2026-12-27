/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

// Real-browser regression for the re-authorization notice: when a persisted
// grant restores with permission=prompt, the bridge parks in needs-gesture and
// a one-time warning toast must reach the real toast host WITHOUT the user
// opening the popover. The grant store is intercepted at IndexedDB (a real
// FileSystemDirectoryHandle cannot be created without the native picker), but
// the whole requestToast -> ToastHost path is unmocked. This is the gap a
// stubbed-status unit test cannot see: the toast never reaching a real host.
test('local files needs-gesture grant raises a one-time toast on restore', async ({
  page,
}, testInfo) => {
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
  // Only the IDB get result is overridden; the transaction lifecycle is real.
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
      queryPermission: async () => 'prompt',
      requestPermission: async () => 'granted',
      async *values() {
        yield srcDirHandle;
        yield readmeHandle;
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
            get: () => fakeHandle,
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
  await page.goto('/?language=en');
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  // The toast must appear on its own (no popover interaction) and name the grant.
  const toast = page.locator('[data-web-shell-toast]', {
    hasText: 'persisted-dir',
  });
  await expect(toast).toBeVisible({ timeout: 20_000 });
  await expect(toast).toContainText('reconnected');
  await expect(toast).toHaveCount(1);
  await page.getByText('E2E Harness Session', { exact: true }).first().click();

  const chip = page.locator('[data-web-shell-local-files-chip]');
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
  const panel = page.locator('[data-web-shell-local-files-panel]');
  await expect(panel.getByRole('button', { name: 'Reconnect' })).toBeVisible({
    timeout: 15_000,
  });

  await page.screenshot({
    path: testInfo.outputPath('local-files-needs-gesture-toast.png'),
    fullPage: false,
  });

  await page.keyboard.press('Escape');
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

  const editor = page.locator('[contenteditable=true]:visible').first();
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
  expect(attachmentUploadCount).toBe(0);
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
