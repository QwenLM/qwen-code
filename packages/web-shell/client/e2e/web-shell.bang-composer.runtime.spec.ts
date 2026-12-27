import { devices, expect, test, type Page } from './utils/test';
import { DaemonHttpError } from '@qwen-code/sdk';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  spawnDaemon,
  type SpawnedDaemon,
} from '../../../../integration-tests/cli/_daemon-harness.js';
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const cliBin = process.env['TEST_CLI_PATH'] ?? join(repoRoot, 'dist/cli.js');
const token = 'bang-composer-runtime-test';
const editorSelector =
  '[data-web-shell-composer-editor] .cm-content, textarea[data-web-shell-composer-editor]';
test.skip(process.platform === 'win32', 'Daemon harness requires POSIX');
test.setTimeout(120_000);
async function startRuntime(enableShell: boolean) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), 'qwen-bang-composer-runtime-')),
  );
  let daemon: SpawnedDaemon | undefined;
  try {
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    await Promise.all([
      mkdir(join(workspace, '.qwen'), { recursive: true }),
      mkdir(home, { recursive: true }),
    ]);
    const settings = JSON.stringify({
      security: { folderTrust: { enabled: true } },
      general: { enableAutoUpdate: false },
      telemetry: { enabled: false },
    });
    const trustedFoldersPath = join(home, 'trustedFolders.json');
    const systemSettingsPath = join(root, 'system.json');
    await Promise.all([
      writeFile(join(workspace, '.qwen', 'settings.json'), settings),
      writeFile(join(home, 'settings.json'), settings),
      writeFile(
        trustedFoldersPath,
        JSON.stringify({ [workspace]: 'TRUST_FOLDER' }),
      ),
      writeFile(systemSettingsPath, '{}'),
    ]);
    const spawned = await spawnDaemon({
      workspaceCwd: workspace,
      token,
      cliBin,
      bootTimeoutMs: 60_000,
      extraArgs: enableShell ? ['--enable-session-shell'] : [],
      envDrop: [/^QWEN_/, /^OPENAI_/, /^ANTHROPIC_/, /^AWS_/],
      env: {
        HOME: home,
        QWEN_HOME: home,
        QWEN_RUNTIME_DIR: join(root, 'runtime'),
        QWEN_CODE_TRUSTED_FOLDERS_PATH: trustedFoldersPath,
        QWEN_CODE_SYSTEM_SETTINGS_PATH: systemSettingsPath,
        QWEN_CODE_SYSTEM_DEFAULTS_PATH: systemSettingsPath,
        QWEN_CLI_ENTRY: join(
          repoRoot,
          'integration-tests/fixtures/mock-acp-child/agent.mjs',
        ),
        MOCK_ACP_PROMPT_DELAY_MS: '500',
      },
    });
    daemon = spawned;
    await expect
      .poll(
        async () => {
          try {
            await spawned.client.grantWorkspaceTrust();
            await spawned.client.ensureWorkspaceRuntime();
            return true;
          } catch (error) {
            if (
              error instanceof DaemonHttpError &&
              (error.status === 503 || error.status === 403)
            ) {
              return false;
            }
            throw error;
          }
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    const session = await spawned.client.createOrAttachSession({
      workspaceCwd: workspace,
      sessionScope: 'thread',
    });
    const openSession = async (page: Page) => {
      await page.goto(
        `${spawned.base}/session/${session.sessionId}#token=${encodeURIComponent(token)}`,
      );
      await expect(page.locator(editorSelector).first()).toBeEditable();
    };
    return {
      daemon: spawned,
      workspace,
      session,
      openSession,
      async close() {
        try {
          await spawned.dispose();
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    await daemon?.dispose().catch(() => undefined);
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
async function frameStyle(page: Page) {
  return page.evaluate(() => {
    const element = document.querySelector(
      '[data-web-shell-composer-content]',
    ) as HTMLElement | null;
    if (!element) return null;
    const style = getComputedStyle(element);
    return {
      border: style.borderTopColor,
      background: style.backgroundColor,
      className: String(element.className),
    };
  });
}
test('real qwen serve shells the composer on desktop and exits one-shot mode', async ({
  browser,
}) => {
  const runtime = await startRuntime(true);
  try {
    const caps = await runtime.daemon.client.capabilities();
    expect(caps.features).toContain('session_shell_command');
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const shellRequests: string[] = [];
    const shellStatuses: number[] = [];
    const promptRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== runtime.daemon.base) return;
      if (url.pathname.endsWith('/shell')) {
        shellRequests.push(request.postData() ?? '');
      }
      if (url.pathname.endsWith('/prompt')) {
        promptRequests.push(request.postData() ?? '');
      }
    });
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.origin !== runtime.daemon.base) return;
      if (url.pathname.endsWith('/shell')) {
        shellStatuses.push(response.status());
      }
    });
    try {
      await runtime.openSession(page);
      const before = await frameStyle(page);
      await page.getByTestId('composer-add-menu-trigger').click();
      const row = page.getByTestId('composer-add-menu-shell');
      await expect(row).toBeVisible();
      await expect(row).toHaveAttribute('aria-label', 'Run command');
      await row.click();
      const chip = page.locator('[data-web-shell-shell-mode-exit]');
      await expect(chip).toBeVisible();
      await expect(chip).toHaveAttribute(
        'aria-label',
        'Shell: Exit shell mode',
      );
      await expect(chip).toHaveAttribute(
        'title',
        new RegExp(runtime.workspace),
      );
      await expect(
        page.getByText('Esc / Backspace to exit', { exact: true }),
      ).toBeVisible();
      await chip.hover();
      const tooltip = page.locator('[role="tooltip"]');
      await expect(tooltip).toBeVisible();
      await expect
        .poll(() =>
          tooltip
            .locator(':scope > div')
            .first()
            .evaluate((element) => getComputedStyle(element).flexDirection),
        )
        .toBe('column');
      await page.mouse.move(0, 0);
      const after = await frameStyle(page);
      expect(after).not.toBeNull();
      expect(before).not.toBeNull();
      expect(after!.border).not.toBe(before!.border);
      expect(after!.background).not.toBe(before!.background);
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      const fontFamily = await editor.evaluate(
        (element) => getComputedStyle(element).fontFamily,
      );
      expect(fontFamily).toMatch(/mono|Menlo|Consolas|Courier/i);
      await editor.click();
      const focused = await frameStyle(page);
      expect(focused).not.toBeNull();
      expect(focused!.border).toBe(after!.border);
      expect(focused!.background).toBe(after!.background);
      await editor.fill('printf real-shell-ok');
      await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
      await expect.poll(() => shellRequests.length).toBeGreaterThan(0);
      await expect.poll(() => shellStatuses.length).toBeGreaterThan(0);
      expect(shellStatuses.at(-1)).toBe(200);
      expect(JSON.parse(shellRequests.at(-1) ?? '{}')).toMatchObject({
        command: expect.stringContaining('printf real-shell-ok'),
      });
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toHaveCount(0);
      expect(promptRequests).toHaveLength(0);
      await page.getByTestId('composer-add-menu-trigger').click();
      await page.getByTestId('composer-add-menu-shell').click();
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toBeVisible();
      await page.getByTestId('composer-add-menu-trigger').click();
      await expect(page.getByTestId('composer-add-menu-shell')).toHaveAttribute(
        'aria-label',
        'Exit shell mode',
      );
      await expect(page.getByTestId('composer-add-menu-btw')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('composer-add-menu-shell')).toHaveCount(0);
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toBeVisible();
      await editor.click();
      await page.keyboard.press('Backspace');
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    await runtime.close();
  }
});
test('real qwen serve keeps the mobile shell chip at 44px and styles the expanded editor', async ({
  browser,
}) => {
  const runtime = await startRuntime(true);
  try {
    const context = await browser.newContext({
      ...devices['Pixel 7'],
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    try {
      await runtime.openSession(page);
      await page.getByTestId('composer-add-menu-trigger').tap();
      await page.getByTestId('composer-add-menu-shell').tap();
      const exit = page.locator('[data-web-shell-shell-mode-exit]');
      await expect(exit).toBeVisible();
      const rect = await exit.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return { width: box.width, height: box.height };
      });
      expect(rect.height).toBeGreaterThanOrEqual(43.5);
      expect(rect.width).toBeGreaterThanOrEqual(43.5);
      const textarea = page.locator('textarea[data-web-shell-composer-editor]');
      const fontFamily = await textarea.evaluate(
        (element) => getComputedStyle(element).fontFamily,
      );
      expect(fontFamily).toMatch(/mono|Menlo|Consolas|Courier/i);
      await page
        .getByRole('button', { name: 'Expand editor', exact: true })
        .tap();
      const dialog = page.locator('[data-web-shell-expanded-editor]');
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute('data-web-shell-shell-mode', '');
      const expandedFont = await dialog
        .locator('textarea')
        .evaluate((element) => getComputedStyle(element).fontFamily);
      expect(expandedFont).toMatch(/mono|Menlo|Consolas|Courier/i);
      await dialog.locator('textarea').press('Backspace');
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  } finally {
    await runtime.close();
  }
});
test('real qwen serve keeps the separator when pasting a script before existing text', async ({
  browser,
}) => {
  const runtime = await startRuntime(true);
  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const shellRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (
        url.origin === runtime.daemon.base &&
        url.pathname.endsWith('/shell')
      ) {
        shellRequests.push(request.postData() ?? '');
      }
    });
    try {
      await runtime.openSession(page);
      await page.getByTestId('composer-add-menu-trigger').click();
      await page.getByTestId('composer-add-menu-shell').click();
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toBeVisible();
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      await editor.click();
      await editor.fill('echo third');
      await page.keyboard.press('ControlOrMeta+Home');
      await editor.evaluate((element, text) => {
        const event = new Event('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(event, 'clipboardData', {
          value: { getData: () => text },
        });
        element.dispatchEvent(event);
      }, '!echo first\necho second\n');
      await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
      await expect.poll(() => shellRequests.length).toBeGreaterThan(0);
      expect(JSON.parse(shellRequests.at(-1) ?? '{}')).toMatchObject({
        command: 'echo first\necho second\necho third',
      });
    } finally {
      await context.close();
    }
  } finally {
    await runtime.close();
  }
});
test('real qwen serve without the capability keeps bang text on the ordinary prompt path', async ({
  browser,
}) => {
  const runtime = await startRuntime(false);
  try {
    const caps = await runtime.daemon.client.capabilities();
    expect(caps.features).not.toContain('session_shell_command');
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
    });
    const page = await context.newPage();
    const shellRequests: string[] = [];
    const promptRequests: string[] = [];
    page.on('request', (request) => {
      const url = new URL(request.url());
      if (url.origin !== runtime.daemon.base) return;
      if (url.pathname.endsWith('/shell')) shellRequests.push(request.url());
      if (url.pathname.endsWith('/prompt')) {
        promptRequests.push(request.postData() ?? '');
      }
    });
    try {
      await runtime.openSession(page);
      await page.getByTestId('composer-add-menu-trigger').click();
      await expect(page.getByTestId('composer-add-menu-shell')).toHaveCount(0);
      await page.keyboard.press('Escape');
      const editor = page.locator(
        '[data-web-shell-composer-editor] .cm-content',
      );
      await editor.fill('!printf literal');
      await expect(
        page.locator('[data-web-shell-shell-mode-chip]'),
      ).toHaveCount(0);
      await page
        .getByRole('button', { name: 'Send message', exact: true })
        .click();
      await expect.poll(() => promptRequests.length).toBeGreaterThan(0);
      expect(promptRequests.at(-1)).toContain('!printf literal');
      expect(shellRequests).toHaveLength(0);
    } finally {
      await context.close();
    }
  } finally {
    await runtime.close();
  }
});
