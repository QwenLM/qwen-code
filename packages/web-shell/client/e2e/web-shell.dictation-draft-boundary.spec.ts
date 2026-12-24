/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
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
