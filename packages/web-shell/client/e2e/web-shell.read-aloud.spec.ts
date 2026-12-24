/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { openSidebarSettings } from './utils/sidebar';
import { join } from 'node:path';
import { expect, test, type Page } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

interface CapturedSpeechCall {
  text: string;
  lang: string;
  rate: number;
  voiceURI: string | null;
  localService: boolean | null;
}

declare global {
  interface Window {
    __readAloudCalls: CapturedSpeechCall[];
    __readAloudCancelCount: number;
  }
}

interface MockVoiceSeed {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  default?: boolean;
}

async function installMockSpeech(page: Page, voices: MockVoiceSeed[]) {
  await page.addInitScript((seedVoices) => {
    window.__readAloudCalls = [];
    window.__readAloudCancelCount = 0;

    class FakeUtterance {
      text: string;
      lang = '';
      rate = 1;
      voice: MockVoiceSeed | null = null;
      onend: (() => void) | null = null;
      onerror: ((event: { error: string }) => void) | null = null;

      constructor(text: string) {
        this.text = text;
      }
    }

    const fakeSynth = {
      speaking: false,
      pending: false,
      paused: false,
      getVoices: () => seedVoices,
      speak: (utterance: FakeUtterance) => {
        fakeSynth.speaking = true;
        window.__readAloudCalls.push({
          text: utterance.text,
          lang: utterance.lang,
          rate: utterance.rate,
          voiceURI: utterance.voice?.voiceURI ?? null,
          localService: utterance.voice?.localService ?? null,
        });
      },
      cancel: () => {
        fakeSynth.speaking = false;
        fakeSynth.pending = false;
        window.__readAloudCancelCount += 1;
      },
      pause: () => {},
      resume: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onvoiceschanged: null,
    };

    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      writable: true,
      value: fakeSynth,
    });
    Object.defineProperty(window, 'SpeechSynthesisUtterance', {
      configurable: true,
      writable: true,
      value: FakeUtterance,
    });
  }, voices);
}

test('reads assistant messages aloud with a local voice and toggles stop @smoke', async ({
  page,
}, testInfo) => {
  await installMockSpeech(page, [
    {
      voiceURI: 'remote-en',
      name: 'Google US English',
      lang: 'en-US',
      localService: false,
      default: true,
    },
    {
      voiceURI: 'local-en',
      name: 'Samantha',
      lang: 'en-US',
      localService: true,
      default: false,
    },
  ]);

  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Summarize the offline TTS architecture', {
        id: 1,
        promptId: 'prompt-1',
      }),
      assistantTextEvent(
        '## Architecture\n\nThe reader uses **on-device** speech synthesis for privacy.\n\n```ts\nconst hidden = true;\n```',
        { id: 2 },
      ),
      turnCompleteEvent('prompt-1', { id: 3 }),
      // Add a second turn so the first assistant message does not receive
      // `.messageFooterVisible` and relies on `:has([data-read-aloud-active])`.
      userTextEvent('Anything else?', {
        id: 4,
        promptId: 'prompt-2',
      }),
      assistantTextEvent('That covers the core flow.', { id: 5 }),
      turnCompleteEvent('prompt-2', { id: 6 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);

  const reply = page.getByText(
    'The reader uses on-device speech synthesis for privacy.',
  );
  await expect(reply).toBeVisible();

  const readButton = page.getByRole('button', { name: 'Read aloud' }).first();
  const footer = readButton.locator('xpath=..');
  await page.mouse.move(0, 0);
  await expect(footer).toHaveCSS('opacity', '0');

  await reply.hover();
  await expect(readButton).toBeVisible();
  await readButton.click();

  const stopButton = page.getByRole('button', { name: 'Stop reading' });
  await expect(stopButton).toBeVisible();
  await expect(stopButton).toHaveAttribute('aria-pressed', 'true');

  // Move pointer away to verify footer remains visible while actively speaking.
  await page.mouse.move(0, 0);
  await expect(stopButton).toBeVisible();
  await expect(stopButton.locator('xpath=..')).toHaveCSS('opacity', '1');

  const calls = await page.evaluate(() => window.__readAloudCalls);
  expect(calls.length).toBeGreaterThanOrEqual(1);
  expect(calls[0]?.text).toBe('Architecture');
  expect(calls[0]?.voiceURI).toBe('local-en');
  expect(calls[0]?.localService).toBe(true);

  if (process.env['READ_ALOUD_CAPTURE_DIR']) {
    await page.screenshot({
      path: join(process.env['READ_ALOUD_CAPTURE_DIR'], 'active-message.png'),
      fullPage: true,
    });
  }

  await stopButton.click();
  const stoppedButton = page
    .getByRole('button', { name: 'Read aloud' })
    .first();
  await expect(stoppedButton).toHaveAttribute('aria-pressed', 'false');
  await page.mouse.move(0, 0);
  await expect(stoppedButton.locator('xpath=..')).toHaveCSS('opacity', '0');
  expect(
    await page.evaluate(() => window.__readAloudCancelCount),
  ).toBeGreaterThan(0);
});

test('fails closed when local-only is enabled without local voices, and lets Settings opt in @smoke', async ({
  page,
}, testInfo) => {
  await installMockSpeech(page, [
    {
      voiceURI: 'remote-en',
      name: 'Google US English',
      lang: 'en-US',
      localService: false,
      default: true,
    },
  ]);

  const scenario = createWebShellDaemonScenario({
    events: [
      userTextEvent('Read my private summary', {
        id: 1,
        promptId: 'prompt-1',
      }),
      assistantTextEvent('Private notes stay on device by default.', { id: 2 }),
      turnCompleteEvent('prompt-1', { id: 3 }),
      // Second turn ensures the first footer has opacity 0 unless the
      // `:has([data-read-aloud-error])` rule keeps the fail-closed notice visible.
      userTextEvent('Noted', {
        id: 4,
        promptId: 'prompt-2',
      }),
      assistantTextEvent('Standing by.', { id: 5 }),
      turnCompleteEvent('prompt-2', { id: 6 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });

  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);

  const reply = page.getByText('Private notes stay on device by default.');
  await expect(reply).toBeVisible();

  const readButton = page.getByRole('button', { name: 'Read aloud' }).first();
  const footer = readButton.locator('xpath=..');
  await page.mouse.move(0, 0);
  await expect(footer).toHaveCSS('opacity', '0');

  await reply.hover();
  await readButton.click();

  const errorNotice = page.getByText(/No local\/offline voice/);
  await expect(errorNotice).toBeVisible();
  await page.mouse.move(0, 0);
  await expect(errorNotice).toBeVisible();
  await expect(errorNotice.locator('xpath=..')).toHaveCSS('opacity', '1');
  expect(await page.evaluate(() => window.__readAloudCalls)).toEqual([]);

  // Open Settings -> UI -> Read aloud and toggle off Local / offline voices only.
  await openSidebarSettings(page);
  const localOnlySwitch = page.getByRole('switch', {
    name: 'Local / offline voices only',
  });
  await expect(localOnlySwitch).toBeVisible();
  await expect(localOnlySwitch).toHaveAttribute('aria-checked', 'true');

  if (process.env['READ_ALOUD_CAPTURE_DIR']) {
    await page.screenshot({
      path: join(process.env['READ_ALOUD_CAPTURE_DIR'], 'settings-ui.png'),
      fullPage: true,
    });
  }

  await localOnlySwitch.click();
  await expect(localOnlySwitch).toHaveAttribute('aria-checked', 'false');

  // Return to the chat and confirm playback now succeeds with the remote voice.
  await page.goto(`/session/${scenario.sessionId}?language=en`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await expect(reply).toBeVisible();
  await reply.hover();
  await page.getByRole('button', { name: 'Read aloud' }).first().click();

  const calls = await page.evaluate(() => window.__readAloudCalls);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.voiceURI).toBe('remote-en');
  expect(calls[0]?.localService).toBe(false);
});
