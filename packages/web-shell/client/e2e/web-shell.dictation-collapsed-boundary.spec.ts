/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
});

const draft = '尚未写完的另一条指令。';
const spoken = '请评估这个改动。';
const combined = `${draft} ${spoken}`;

async function openSession(page: Page, baseURL: string | undefined) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: async () =>
          new AudioContext({ sampleRate: 16000 }).createMediaStreamDestination()
            .stream,
      },
    });
  });
  const scenario = createWebShellDaemonScenario({
    voice: { enabled: true, mode: 'tap' },
    events: [
      userTextEvent('Prior prompt', { id: 1 }),
      assistantTextEvent('Ready', { id: 2 }),
      turnCompleteEvent('prior', { id: 3 }),
    ],
  });
  scenario.capabilities.features.push('voice_transcribe');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  const submissions: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (
      request.method() === 'POST' &&
      /\/(?:prompt|shell|mid-turn-message)\/?$/.test(path)
    ) {
      submissions.push(path);
    }
  });
  let finish: ((text: string) => void) | undefined;
  await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
    ws.send(JSON.stringify({ type: 'ready' }));
    ws.send(JSON.stringify({ type: 'interim', text: '请评估' }));
    ws.onMessage((message) => {
      if (typeof message !== 'string' || JSON.parse(message).type !== 'stop')
        return;
      finish = (text) => {
        ws.send(JSON.stringify({ type: 'final', text }));
        ws.close();
      };
    });
  });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  const editor = page.locator('textarea[data-web-shell-composer-editor]');
  await expect(editor).toBeVisible();
  const voice = (action: string) =>
    page.locator(`[data-web-shell-collapsed-voice-${action}]`);
  const start = async () => {
    finish = undefined;
    if (await editor.isVisible()) {
      await editor.blur();
      await page.locator('[data-web-shell-mobile-collapse-composer]').tap();
    }
    await voice('trigger').tap();
    await expect(voice('pill')).toBeVisible();
    await expect(voice('interim')).toHaveText('请评估');
  };
  const finalize = async (text = spoken) => {
    await expect.poll(() => Boolean(finish)).toBe(true);
    finish!(text);
  };
  const changeDraft = async () => {
    await editor.evaluate((node: HTMLTextAreaElement, value) => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(node, value);
      node.dispatchEvent(new InputEvent('input', { bubbles: true }));
    }, draft);
    await expect(
      page.locator('[data-web-shell-collapsed-composer-draft-dot]'),
    ).toBeVisible();
  };
  const expectEditing = async (text: string) => {
    await expect(editor).toBeVisible();
    await expect(editor).toHaveValue(`${text} `);
    await expect(editor).not.toBeFocused();
    expect(submissions).toEqual([]);
  };
  return { editor, voice, start, finalize, changeDraft, expectEditing };
}

test('a command prefix in the final transcript requires review after direct Send @smoke', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, expectEditing } = await openSession(
    page,
    baseURL,
  );
  await start();
  await voice('send').tap();
  await finalize('!pwd');
  await expectEditing('!pwd');
});

test('collapsed streaming send rechecks the draft while waiting for final @smoke', async ({
  page,
  baseURL,
}) => {
  const { start, voice, finalize, changeDraft, expectEditing } =
    await openSession(page, baseURL);
  await start();
  await voice('send').tap();
  await changeDraft();
  await finalize();
  await expectEditing(combined);
});

test('expanding during direct send cannot consume the same transcript twice @smoke', async ({
  page,
  baseURL,
}) => {
  const { start, voice, editor, finalize, expectEditing } = await openSession(
    page,
    baseURL,
  );
  await start();
  await voice('send').tap();
  await page.locator('[data-web-shell-collapsed-composer-expand]').tap();
  await expect(editor).toBeVisible();
  const send = page.locator('[data-web-shell-composer-submit]');
  await expect(send).toBeDisabled();
  await send.evaluate((button: HTMLButtonElement) => button.click());
  await finalize();
  await expectEditing(spoken);
});
