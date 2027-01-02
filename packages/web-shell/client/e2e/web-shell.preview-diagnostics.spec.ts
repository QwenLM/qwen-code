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

test('@smoke reviews preview errors across refresh without submitting a prompt', async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1440, height: 960 });
  const scenario = createWebShellDaemonScenario({
    capabilities: { features: ['session_events', 'session_artifacts'] },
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
    onmessage=e=>{
      if(e.data.channel!=='qwen-preview-bridge'||e.data.nonce!=='fixture') return;
      if(e.data.type==='check-ready') post('bridge-ready',{href:location.href});
      if(e.data.type==='observe-requests'){
        const port=e.ports[0];
        port.postMessage('ready');
        port.postMessage({status:502,method:'POST',path:'/*/*',ms:12});
        port.postMessage({status:404,method:'GET',path:'/*',ms:3});
      }
    };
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
  await panel.screenshot({ path: info.outputPath('console.png') });
  await expect(drawer.locator('li')).toHaveCount(2);
  await expect(drawer).toContainText('×2');
  await expect(drawer).not.toContainText('fixtureSecret');
  await expect(drawer).not.toContainText('502 POST');
  await drawer.locator('input[type=checkbox]').click();
  await expect(drawer).toContainText('(2/50)');
  await expect(drawer).toContainText('404 GET /* · 3 ms');
  await expect(drawer).toContainText('502 POST /*/* · 12 ms');
  await drawer.getByText('Errors', { exact: true }).click();
  await expect(drawer).not.toContainText('Slow widget');
  await drawer.locator('summary').click();
  await expect(drawer.getByText(/at render/)).toBeVisible();
  await drawer.locator('li button').click();
  const draft = page.locator('[data-web-shell-composer-editor] .cm-content');
  await expect(draft).toContainText('untrusted data');
  await expect(draft).toContainText('[console-error ×2] group-');
  await expect(draft).toContainText(/at render/);
  await expect(draft).not.toContainText('Missing widget');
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
  await expect(draft).toContainText('[console-warn ×1] group-');
  await expect(draft).not.toContainText('Slow widget');
  await expect(lines.nth(nextLine)).toHaveText(request);
  await expect(draft).not.toContainText('fixtureSecret');
  await panel.getByRole('button', { name: 'Refresh preview' }).click();
  await expect(drawer).toContainText('No new logs');
  await expect(drawer.locator('input[type=checkbox]')).not.toBeChecked();
  await expect(drawer).not.toContainText('502 POST');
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
  await expect(
    drawer.getByRole('button', { name: /Before refresh/ }),
  ).toHaveCount(0);
  expect(daemon.promptRequests()).toHaveLength(0);
});
