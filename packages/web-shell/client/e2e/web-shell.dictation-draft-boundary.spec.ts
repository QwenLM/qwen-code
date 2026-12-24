/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ],
  },
});

const initial = '请检查项目。';
const edit = '下一个问题。';
const transcript = '仅分析，不做修改。';

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: { width: touch ? 390 : 1280, height: 844 },
    });
    for (const edited of [true, false]) {
      test(
        edited
          ? 'keeps edits made after Send and the final transcript for a second confirmation @smoke'
          : 'sends an unchanged draft with dictation once @smoke',
        async ({ page, browserName }, testInfo) => {
          test.skip(browserName !== 'chromium', 'Uses Chromium fake media');
          const scenario = createWebShellDaemonScenario({
            voice: { enabled: true, mode: 'tap' },
          });
          scenario.capabilities.features.push('voice_transcribe');
          const daemon = await installMockDaemon(page, scenario, {
            baseURL: String(testInfo.project.use.baseURL),
          });
          let stops = 0;
          let finish!: () => void;
          await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
            ws.onMessage((message) => {
              if (typeof message !== 'string') return;
              const { type } = JSON.parse(message);
              if (type === 'start') {
                ws.send(JSON.stringify({ type: 'interim', text: '仅分析' }));
              } else if (type === 'stop') {
                stops++;
                finish = () =>
                  ws.send(JSON.stringify({ type: 'final', text: transcript }));
              }
            });
          });
          await page.goto(`/session/${scenario.sessionId}`);
          await daemon.sse.waitForConnection(scenario.sessionId);
          await daemon.sendEvent(
            replayCompleteEvent({
              sessionId: scenario.sessionId,
              replayedCount: 0,
            }),
          );
          const editor = page.locator(
            touch
              ? 'textarea[data-web-shell-composer-editor]'
              : '[data-web-shell-composer-editor] .cm-content',
          );
          const send = page.locator('[data-web-shell-composer-submit]');
          const start = page.getByRole('button', {
            name: 'Start voice dictation',
            exact: true,
          });
          await editor.click();
          await page.keyboard.insertText(initial);
          await start.click();
          await expect(
            page.getByRole('button', { name: 'Stop dictation', exact: true }),
          ).toBeVisible();
          if (touch || edited) {
            await send.click();
          } else {
            await editor.press('Enter');
            await editor.press('Enter');
          }
          await expect.poll(() => stops).toBe(1);
          await expect(send).toBeDisabled();
          if (edited) {
            await editor.press('End');
            await page.keyboard.insertText(edit);
            if (touch) await expect(editor).toHaveValue(initial + edit);
            else await expect(editor).toHaveText(initial + edit);
          }
          expect(daemon.promptRequests()).toHaveLength(0);
          finish();
          const expected = `${initial}${edited ? edit : ''} ${transcript}`;
          if (edited) {
            await expect(start).toBeVisible();
            await expect(send).toBeEnabled();
            if (touch) await expect(editor).toHaveValue(`${expected} `);
            else await expect(editor).toHaveText(expected);
            await expect(editor).toBeEditable();
            expect(daemon.promptRequests()).toHaveLength(0);
            await send.click();
          }
          await expect.poll(() => daemon.promptRequests().length).toBe(1);
          expect(daemon.promptRequests()[0].body).toMatchObject({
            prompt: [{ type: 'text', text: expected }],
          });
          expect(stops).toBe(1);
        },
      );
    }
  });
}

const workflowOption = () => ({
  id: 'workflow_mode',
  name: 'Workflow mode',
  type: 'select',
  currentValue: 'off',
  options: [
    { value: 'off', name: 'Off' },
    { value: 'on', name: 'On' },
  ],
  _meta: {
    'qwen.workflowMode': {
      available: true,
      effective: false,
    },
  },
});

async function openPendingModeSend(
  page: Page,
  baseURL: string | undefined,
  scenario: ReturnType<typeof createWebShellDaemonScenario>,
) {
  scenario.capabilities.features.push('voice_transcribe');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let stops = 0;
  let finish!: () => void;
  await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      const { type } = JSON.parse(message);
      if (type === 'start') {
        ws.send(JSON.stringify({ type: 'interim', text: '仅分析' }));
      } else if (type === 'stop') {
        stops++;
        finish = () =>
          ws.send(JSON.stringify({ type: 'final', text: transcript }));
      }
    });
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: 0,
    }),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  const send = page.locator('[data-web-shell-composer-submit]');
  await editor.click();
  await page.keyboard.insertText(initial);
  await page
    .getByRole('button', { name: 'Start voice dictation', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Stop dictation', exact: true }),
  ).toBeVisible();
  await send.click();
  await expect.poll(() => stops).toBe(1);
  await expect(send).toBeDisabled();
  return { daemon, editor, send, finish: () => finish() };
}

test('holds a final transcript while a Workflow change is pending @smoke', async ({
  page,
  baseURL,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { daemon, editor, send, finish } = await openPendingModeSend(
    page,
    baseURL,
    createWebShellDaemonScenario({
      voice: { enabled: true, mode: 'tap' },
      state: { configOptions: [workflowOption()] },
    }),
  );
  await page.route('**/session/*/config-option', async (route) => {
    entered();
    await gate;
    await route.fallback();
  });
  await page.getByTestId('composer-add-menu-trigger').click();
  const toggle = page.getByTestId('composer-add-menu-workflow');
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await held;
  finish();
  const expected = `${initial} ${transcript}`;
  await expect(editor).toHaveText(expected);
  expect(daemon.promptRequests()).toHaveLength(0);
  release();
  await expect.poll(() => daemon.configOptionRequests().length).toBe(1);
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.promptRequests()[0].body).toMatchObject({
    prompt: [{ type: 'text', text: expected }],
  });
});

test('holds a final transcript while a Shift+Tab approval change is pending @smoke', async ({
  page,
  baseURL,
}) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const held = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const { daemon, editor, send, finish } = await openPendingModeSend(
    page,
    baseURL,
    createWebShellDaemonScenario({
      voice: { enabled: true, mode: 'tap' },
    }),
  );
  await page.route('**/session/*/approval-mode', async (route) => {
    entered();
    await gate;
    await route.fallback();
  });
  await editor.focus();
  await page.keyboard.press('Shift+Tab');
  await held;
  finish();
  const expected = `${initial} ${transcript}`;
  await expect(editor).toHaveText(expected);
  expect(daemon.promptRequests()).toHaveLength(0);
  release();
  await expect
    .poll(
      () =>
        daemon.requests.filter((request) =>
          request.path.endsWith('/approval-mode'),
        ).length,
    )
    .toBe(1);
  await expect(send).toBeEnabled();
  await send.click();
  await expect.poll(() => daemon.promptRequests().length).toBe(1);
  expect(daemon.promptRequests()[0].body).toMatchObject({
    prompt: [{ type: 'text', text: expected }],
  });
});
