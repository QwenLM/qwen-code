/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { expect, test, type Locator, type Page } from '@playwright/test';
import type { DaemonWorkspaceHooksStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
} from './utils/mockDaemon';

const repoRoot = path.resolve(import.meta.dirname, '../../../..');
const cliEntry = path.join(repoRoot, 'packages/cli/dist/index.js');
const brokenCommand = 'bash ./native-missing-script.sh';
const brokenKey = `v1:PreToolUse:Bash:${createHash('sha256')
  .update(JSON.stringify({ type: 'command', command: brokenCommand }))
  .digest('hex')
  .slice(0, 16)}`;

async function api<T>(
  port: number,
  token: string,
  method: string,
  route: string,
  body?: unknown,
): Promise<{ status: number; body: T }> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Qwen-Serve-Mutate': '1',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status !== 200)
    throw new Error(`${route}: ${res.status} ${await res.text()}`);
  return { status: res.status, body: (await res.json()) as T };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('no ephemeral port');
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function attachNativeHooksApi(page: Page, port: number, token: string) {
  await page.route(
    /\/workspaces?(?:\/[^/]+)?\/hooks(?:\/state)?(?:\?.*)?$/,
    async (route) => {
      const request = route.request();
      const target = new URL(request.url());
      target.protocol = 'http:';
      target.hostname = '127.0.0.1';
      target.port = String(port);
      console.log('NATIVE_API', request.method(), target.pathname);
      const response = await fetch(target, {
        method: request.method(),
        headers: {
          authorization: `Bearer ${token}`,
          'x-qwen-serve-mutate': '1',
          ...(request.postData() === null
            ? {}
            : { 'content-type': 'application/json' }),
        },
        ...(request.postData() === null ? {} : { body: request.postData()! }),
      });
      await route.fulfill({
        status: response.status,
        contentType: response.headers.get('content-type') ?? undefined,
        body: await response.text(),
      });
    },
  );
}

async function settled(dialog: Locator) {
  await expect(dialog).toContainText('PreToolUse');
  await expect(dialog.locator('#workspace-hooks-master-switch')).toBeVisible();
  await dialog.page().evaluate(async () => {
    await document.fonts.ready;
  });
}

async function stopDaemon(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test('real daemon hooks management and multilingual screenshots @smoke', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const port = await freePort();
  const token = 'native-hooks-ui-test-token';
  const root = mkdtempSync(path.join(tmpdir(), 'hk-r8-ui-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(path.join(home, '.qwen'), { recursive: true });
  mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
  mkdirSync(path.join(workspace, 'scripts'), { recursive: true });
  writeFileSync(
    path.join(workspace, 'scripts', 'lint.sh'),
    '#!/bin/sh\nexit 0\n',
  );
  chmodSync(path.join(workspace, 'scripts', 'lint.sh'), 0o755);
  writeFileSync(
    path.join(home, '.qwen', 'settings.json'),
    JSON.stringify({
      security: {
        auth: { selectedType: 'openai' },
        folderTrust: { enabled: true },
      },
      model: { name: 'gpt-4o-mini' },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              {
                type: 'command',
                name: 'native-healthy',
                command: 'bash scripts/lint.sh',
              },
              {
                type: 'command',
                name: 'native-broken',
                command: brokenCommand,
              },
              {
                type: 'http',
                name: 'native-notify',
                url: 'https://hooks.example.invalid/notify',
              },
            ],
          },
        ],
      },
    }),
  );
  writeFileSync(
    path.join(home, '.qwen', 'trustedFolders.json'),
    JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
  );
  let child: ChildProcess | undefined;
  let daemonLog = '';
  try {
    child = spawn(
      process.execPath,
      [
        cliEntry,
        'serve',
        '--port',
        String(port),
        '--token',
        token,
        '--workspace',
        workspace,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
        env: {
          PATH: process.env.PATH,
          HOME: home,
          QWEN_HOME: path.join(home, '.qwen'),
          OPENAI_API_KEY: 'test-only-no-model-request',
        },
      },
    );
    child.stderr?.on('data', (chunk) => {
      daemonLog += String(chunk);
    });
    let healthy = false;
    for (let attempt = 0; attempt < 240; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/health`, {
          headers: { authorization: `Bearer ${token}` },
        });
        if (response.ok) {
          healthy = true;
          break;
        }
      } catch {
        // The daemon binds its socket before the workspace runtime is ready.
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    expect(healthy, daemonLog).toBe(true);
    await api(port, token, 'POST', '/session', { cwd: workspace });
    const initial = await api<DaemonWorkspaceHooksStatus>(
      port,
      token,
      'GET',
      '/workspace/hooks?includeHealth=true',
    );
    expect(initial.body.initialized).toBe(true);
    console.log('INITIAL_HOOKS', JSON.stringify(initial.body, null, 2));
    const initialBroken = initial.body.hooks.find(
      (entry) =>
        entry.config.type === 'command' &&
        entry.config.name === 'native-broken',
    );
    expect(initialBroken?.health?.code).toBe('missing_script');
    expect(initialBroken?.hookKey).toBe(brokenKey);

    const scenario = createWebShellDaemonScenario({
      capabilities: {
        workspaces: [
          { id: 'native', cwd: workspace, primary: true, trusted: true },
        ],
      },
    });
    await page.setViewportSize({ width: 1280, height: 720 });
    await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await attachNativeHooksApi(page, port, token);
    await page.goto(
      `/e2e/hooks-management-harness.html?workspaceCwd=${encodeURIComponent(workspace)}`,
    );
    const dialog = page.locator('[role="dialog"]');
    await settled(dialog);
    const brokenSwitch = dialog
      .locator('div.gap-1.rounded-md', { hasText: 'native-missing-script.sh' })
      .locator('[role="switch"]');
    await expect(brokenSwitch).toHaveAttribute('aria-checked', 'true');
    await dialog.screenshot({
      path: testInfo.outputPath('native-en-desktop.png'),
    });

    await dialog
      .getByRole('button', { name: 'Disable all broken hooks' })
      .click();
    await expect(brokenSwitch).toHaveAttribute('aria-checked', 'false');
    await dialog.screenshot({
      path: testInfo.outputPath('native-en-disabled.png'),
    });
    const disabled = await api<DaemonWorkspaceHooksStatus>(
      port,
      token,
      'GET',
      '/workspace/hooks',
    );
    const broken = disabled.body.hooks.find(
      (entry) =>
        entry.config.type === 'command' &&
        entry.config.name === 'native-broken',
    );
    expect(broken?.enabled).toBe(false);
    expect(broken?.disabledScopes).toContain('user');
    expect(broken?.hookKey).toBe(brokenKey);
    const persisted = readFileSync(
      path.join(home, '.qwen', 'settings.json'),
      'utf8',
    );
    expect(JSON.parse(persisted).hooks.disabled).toEqual([brokenKey]);
    expect(JSON.parse(persisted).security.auth.selectedType).toBe('openai');

    const master = dialog.locator('#workspace-hooks-master-switch');
    await master.click();
    await expect(master).toHaveAttribute('aria-checked', 'true');
    await dialog.screenshot({
      path: testInfo.outputPath('native-master-disabled.png'),
    });
    const globallyDisabled = await api<DaemonWorkspaceHooksStatus>(
      port,
      token,
      'GET',
      '/workspace/hooks',
    );
    expect(globallyDisabled.body.disabled).toBe(true);
    expect(globallyDisabled.body.allHooksDisabledScope).toBe('user');

    await master.click();
    await expect(master).toHaveAttribute('aria-checked', 'false');
    const zhPage = await page.context().newPage();
    await installMockDaemon(zhPage, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await attachNativeHooksApi(zhPage, port, token);
    await zhPage.setViewportSize({ width: 390, height: 844 });
    await zhPage.goto(
      `/e2e/hooks-management-harness.html?workspaceCwd=${encodeURIComponent(workspace)}&lang=zh-CN`,
    );
    const zhDialog = zhPage.locator('[role="dialog"]');
    await settled(zhDialog);
    await expect(zhDialog).toContainText('禁用全部 Hooks');
    await expect(zhDialog).toContainText('用户');
    const box = await zhDialog.boundingBox();
    expect(box).not.toBeNull();
    expect((box?.x ?? -1) >= 0).toBe(true);
    expect((box?.x ?? 0) + (box?.width ?? 999) <= 391).toBe(true);
    expect(
      await zhPage.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(391);
    await expect(zhDialog.locator('[data-dialog-close]')).toBeVisible();
    await zhPage.screenshot({
      path: testInfo.outputPath('native-zh-mobile.png'),
    });
  } finally {
    await stopDaemon(child);
    testInfo.attach('daemon.log', {
      body: daemonLog,
      contentType: 'text/plain',
    });
    rmSync(root, { recursive: true, force: true });
  }
});
