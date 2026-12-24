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
} from './utils/mockDaemon';

test.use({
  launchOptions: {
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ],
  },
});

const draft = 'Keep this draft';
const error = { type: 'error', message: 'Voice transcription failed.' };
const final = { type: 'final', text: '  dictated tail  ' };
const failure = 'Voice transcription failed. Please try again.';

async function openDraft(
  page: Page,
  baseURL: string | undefined,
  ...replies: Array<typeof error | typeof final>
) {
  await page.routeWebSocket(/\/voice\/stream(?:\?|$)/, (ws) => {
    ws.onMessage((message) => {
      if (typeof message !== 'string') return;
      const { type } = JSON.parse(message);
      if (type === 'start') {
        ws.send(JSON.stringify({ type: 'interim', text: 'unfinished' }));
      }
      if (type === 'stop' && replies.length) {
        ws.send(JSON.stringify(replies.shift()));
      }
    });
  });
  const scenario = createWebShellDaemonScenario({
    voice: { enabled: true, mode: 'tap' },
  });
  scenario.capabilities.features.push('voice_transcribe');
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  const editor = page.locator('[data-web-shell-composer-editor] .cm-content');
  await editor.click();
  await page.keyboard.insertText(draft);
  const submit = page.locator('[data-web-shell-composer-submit]');
  const queue = page.locator('[data-web-shell-queued-prompts]');
  const start = page.getByRole('button', { name: 'Start voice dictation' });
  const retry = page.getByRole('button', {
    name: /Voice error — click to retry/,
  });
  const stop = page.getByRole('button', { name: 'Stop dictation' });
  async function record(button = start) {
    await button.click();
    await expect(stop).toBeVisible();
  }
  async function expectPreserved(priorPrompts = 0) {
    await expect(submit).toBeEnabled();
    await expect(editor).toHaveText(draft);
    await expect(queue).toHaveCount(0);
    expect(daemon.promptRequests()).toHaveLength(priorPrompts);
  }
  async function expectSentOnce(text: string) {
    await expect.poll(() => daemon.promptRequests().length).toBe(1);
    await expect(submit).toHaveAccessibleName('esc to cancel');
    await expect(queue).toHaveCount(0);
    expect(daemon.promptRequests()).toMatchObject([
      { body: { prompt: [{ type: 'text', text }] } },
    ]);
  }
  return {
    daemon,
    editor,
    submit,
    queue,
    start,
    stop,
    retry,
    record,
    expectPreserved,
    expectSentOnce,
  };
}

test('Send cancels on ASR error; a fresh dictation sends only its own final once @smoke', async ({
  page,
  baseURL,
}) => {
  const ui = await openDraft(page, baseURL, error, final);
  await ui.record();
  await ui.submit.click();
  await expect(page.getByText(failure)).toBeVisible();
  await ui.expectPreserved();

  await ui.record(ui.retry);
  await ui.submit.click();
  await ui.expectSentOnce(`${draft} dictated tail`);
});

test('Enter cancels on empty final; only a new Send submits the original draft @smoke', async ({
  page,
  baseURL,
}) => {
  const ui = await openDraft(page, baseURL, { type: 'final', text: '' });
  await ui.record();
  await ui.editor.press('Enter');
  await expect(
    page.getByText('No speech detected.', { exact: true }),
  ).toBeVisible();
  await ui.expectPreserved();

  await ui.submit.click();
  await ui.expectSentOnce(draft);
});

test('a transcription timeout preserves text and attachments @smoke', async ({
  page,
  baseURL,
}) => {
  await page.clock.install();
  const ui = await openDraft(page, baseURL);
  await page
    .locator('[data-web-shell-composer] input[type="file"]')
    .first()
    .setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Keep this attachment'),
    });
  const attachments = page.locator('[data-web-shell-composer-attachments]');
  await expect(attachments).toContainText('notes.txt');
  await ui.record();
  await ui.submit.click();
  await expect(
    page.getByRole('status', { name: 'Transcribing…' }),
  ).toBeVisible();
  await page.clock.fastForward(60_001);
  await expect(
    page.getByText('Transcription timed out.', { exact: true }),
  ).toBeVisible();
  await ui.expectPreserved();
  await expect(attachments).toContainText('notes.txt');
});

test('cancelling a connecting capture also cancels the pending Send @smoke', async ({
  page,
  baseURL,
}) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () =>
      new Promise<MediaStream>(() => {});
  });
  const ui = await openDraft(page, baseURL);
  await ui.start.click();
  const connecting = page.getByRole('button', { name: 'Starting…' });
  await expect(connecting).toBeVisible();
  await ui.submit.click();
  await expect(ui.submit).toBeDisabled();
  await connecting.click();
  await expect(ui.start).toBeVisible();
  await ui.expectPreserved();
});

test('Enter during an active turn queues only a successful dictation @smoke', async ({
  page,
  baseURL,
}) => {
  const ui = await openDraft(page, baseURL, error, final);
  await ui.editor.fill('Start turn');
  await ui.editor.press('Enter');
  await ui.expectSentOnce('Start turn');
  await ui.daemon.sendEvent(
    assistantTextEvent('Working', {
      id: 2,
      sessionId: ui.daemon.scenario.sessionId,
    }),
  );
  await expect(page.getByText('Working', { exact: true })).toBeVisible();
  await ui.editor.fill(draft);
  await ui.record();
  await ui.editor.press('Enter');
  await expect(page.getByText(failure)).toBeVisible();
  await ui.expectPreserved(1);
  expect(
    ui.daemon.requests.filter(
      (r) =>
        r.method === 'POST' &&
        /\/(mid-turn-message|pending-prompts)$/.test(r.path),
    ),
  ).toHaveLength(0);

  await ui.record(ui.retry);
  await ui.editor.press('Enter');
  await expect(ui.queue).toContainText(`${draft} dictated tail`);
  expect(ui.daemon.promptRequests()).toHaveLength(1);
});

test('Stop inserts the final once without sending @smoke', async ({
  page,
  baseURL,
}) => {
  const ui = await openDraft(page, baseURL, final);
  await ui.record();
  await ui.stop.click();
  await expect(ui.editor).toHaveText(`${draft} dictated tail`);
  expect(ui.daemon.promptRequests()).toHaveLength(0);
});
