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

test('reviews preview errors across refresh without submitting a prompt', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const scenario = createWebShellDaemonScenario({
    capabilities: {
      features: [
        'session_events',
        'session_artifacts',
        'session_shell_command',
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(info.project.use.baseURL),
  });
  await page.route('**/api/preview-bridge/sessions/*', (route) =>
    route.fulfill({ status: 204 }),
  );
  let revision = 0;
  await page.route('**/api/preview-bridge/sessions', (route) => {
    const proxyOrigin = `http://127.0.0.1:${49310 + ++revision}`;
    return route.fulfill({
      json: {
        proxyOrigin,
        proxyUrl: proxyOrigin + '/',
        bridgeId: String(revision),
        nonce: 'fixture',
      },
    });
  });
  await page.route(/^http:\/\/127\.0\.0\.1:4931\d\//, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<button>Emit</button><script>
    const post=(type,payload)=>parent.postMessage({channel:'qwen-preview-bridge',nonce:'fixture',type,payload},'*');
    onmessage=e=>{if(e.data.type==='check-ready') post('bridge-ready',{href:location.href})};
    document.querySelector('button').onclick=()=>{
      for(const id of ['1','2']) post('diagnostic-event',{id,kind:'console-error',message:'Missing widget token=fixtureSecret',stack:'at render (/app.js:4)'});
      post('diagnostic-event',{id:'3',kind:'console-warn',message:'Slow widget'});
    };</script>`,
    }),
  );
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await page
    .getByRole('button', { name: 'Toggle right panel', exact: true })
    .click();
  await page.getByTestId('right-panel-open-web-preview').click();
  const panel = page.locator('[data-web-shell-web-preview]:visible');
  await panel.getByRole('textbox').fill('http://127.0.0.1:49310/');
  await panel.getByRole('button', { name: 'Open', exact: true }).click();
  await panel.getByRole('button', { name: 'Console' }).click();
  const drawer = panel.locator('[data-web-shell-preview-diagnostics]');
  const emit = panel.frameLocator('iframe').getByText('Emit');
  await expect(drawer).toBeVisible();
  await emit.click();
  await expect(drawer).toContainText('Slow widget');
  const draft = page.locator('[data-web-shell-composer-editor] .cm-content');
  const capture = panel.getByRole('button', { name: 'Capture preview' });
  const bulk = drawer.getByText('Draft fixes');
  await expect(capture).toBeVisible();
  await expect(bulk).toBeVisible();
  await page.getByTestId('composer-add-menu-trigger').click();
  await page.getByTestId('composer-add-menu-shell').click();
  await draft.fill('Placeholder');
  const exitShell = page.locator('[data-web-shell-shell-mode-exit]');
  await expect(exitShell).toBeVisible();
  await expect(drawer).toContainText('Slow widget');
  await expect(drawer.locator('li button')).toHaveCount(0);
  await expect(bulk).toHaveCount(0);
  await expect(capture).toHaveCount(0);
  await expect(draft).toHaveText('Placeholder');
  await exitShell.click();
  await expect(capture).toBeVisible();
  await expect(bulk).toBeVisible();
  await draft.fill('');
  await panel.screenshot({ path: info.outputPath('console.png') });
  await expect(drawer.locator('li')).toHaveCount(2);
  await expect(drawer).toContainText('×2');
  await expect(drawer).not.toContainText('fixtureSecret');
  await drawer.getByText('Errors', { exact: true }).click();
  await expect(drawer).not.toContainText('Slow widget');
  await drawer.locator('summary').click();
  await expect(drawer.getByText(/at render/)).toBeVisible();
  const inspect = panel.getByRole('button', { name: 'Inspect', exact: true });
  await inspect.click();
  await emit.evaluate((node) => node.setAttribute('data-picked', 'true'));
  await page.getByRole('button', { name: 'Fullscreen', exact: true }).click();
  await expect(inspect).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Exit fullscreen' }).click();
  await expect(inspect).toHaveAttribute('aria-pressed', 'true');
  await expect(drawer.getByText(/at render/)).toBeVisible();
  await expect(emit).toHaveAttribute('data-picked', 'true');
  await inspect.click();
  await drawer.locator('li button').click();
  await expect(draft).toContainText('Missing widget');
  await expect(draft).not.toContainText('Slow widget');
  const lines = draft.locator('.cm-line');
  const request = /^Please diagnose and fix these preview issues\./;
  await expect(lines.first()).toHaveText(request);
  await draft.fill('Keep draft');
  await draft.press('ControlOrMeta+a');
  await drawer.locator('li button').click();
  await expect(lines.first()).toHaveText('Keep draft');
  await expect(lines.nth(1)).toHaveText(request);
  const nextLine = (await lines.count()) - 1;
  await expect(lines.nth(nextLine)).toHaveText('');
  await drawer.getByText('Warnings', { exact: true }).click();
  await expect(drawer).not.toContainText('Missing widget');
  await drawer.getByText('All', { exact: true }).click();
  await drawer.getByText('Draft fixes').click();
  await expect(draft).toContainText('Slow widget');
  await expect(lines.nth(nextLine)).toHaveText(request);
  await expect(draft).not.toContainText('fixtureSecret');
  await panel.getByRole('button', { name: 'Refresh preview' }).click();
  await expect(drawer).toContainText('No new logs');
  await drawer.getByRole('button', { name: /Before refresh/ }).click();
  await expect(drawer).toContainText('×2');
  await drawer.getByRole('button', { name: /Current/ }).click();
  await emit.click();
  await expect(drawer).toContainText('Seen again');
  await page.emulateMedia({ colorScheme: 'dark' });
  await drawer.evaluate((element) => {
    element.style.width = '300px';
  });
  await drawer.locator('summary').click();
  await drawer.screenshot({ path: info.outputPath('narrow.png') });
  expect(
    await drawer.evaluate(
      (element) => element.scrollWidth - element.clientWidth,
    ),
  ).toBe(0);
  await drawer
    .getByRole('button', { name: 'Clear captured diagnostics' })
    .click();
  await expect(drawer.locator('li')).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});
