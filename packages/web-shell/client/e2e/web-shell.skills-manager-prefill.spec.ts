/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Page } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

const name = 'review-export';

async function openSession(page: Page, baseURL?: string) {
  const events = [
    userTextEvent('Check the exporter.', { id: 1 }),
    assistantTextEvent('The export is ready.', { id: 2 }),
    turnCompleteEvent('export', { id: 3 }),
  ];
  const scenario = createWebShellDaemonScenario({
    events,
    capabilities: {
      features: [...DEFAULT_DAEMON_CAPABILITIES_FEATURES, 'session_generation'],
    },
    supportedCommands: { availableSkills: [name] },
    skills: {
      skills: [
        {
          kind: 'skill',
          name,
          description: 'Review an export',
          level: 'user',
          status: 'ok',
          modelInvocable: true,
        },
      ],
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({
      sessionId: scenario.sessionId,
      replayedCount: events.length,
    }),
  );
  return {
    daemon,
    editor: page.locator('[data-web-shell-composer-editor] .cm-content'),
  };
}

async function openSkill(page: Page) {
  await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  await page.getByRole('tab', { name: 'Skills' }).click();
  await page.getByRole('button', { name, exact: true }).click();
}

test('referencing a skill preserves the draft without requesting a session suggestion @smoke', async ({
  page,
  baseURL,
}) => {
  const { daemon, editor } = await openSession(page, baseURL);
  const generations = () =>
    daemon.requests.filter(
      (request) =>
        request.method === 'POST' && request.path.endsWith('/generate'),
    );
  const text = `/${name} draft42`;
  await editor.fill(text);
  await expect.poll(() => generations().length).toBeGreaterThanOrEqual(1);
  const [control] = generations();
  expect(JSON.stringify(control.body)).toContain(text);
  await editor.fill('draft42');
  await openSkill(page);
  const generationCountBeforeReference = generations().length;
  await page.getByRole('button', { name: 'Reference skill' }).click();
  await expect(editor).toHaveText(text);
  // Observe beyond the 700 ms suggestion debounce, not just the navigation.
  await page.waitForTimeout(1500);
  expect(daemon.promptRequests()).toHaveLength(0);
  expect(generations()).toHaveLength(generationCountBeforeReference);
});

test('referencing a skill preserves reply quotes and attachments @smoke', async ({
  page,
  baseURL,
}) => {
  const { daemon, editor } = await openSession(page, baseURL);
  await editor.fill('draft42');
  const reply = page.getByText('The export is ready.', { exact: true });
  await reply.selectText();
  await reply.dispatchEvent('pointerup', { pointerType: 'mouse', button: 0 });
  await page.getByRole('button', { name: 'Quote', exact: true }).click();
  await page
    .locator('[data-web-shell-composer] input[type="file"]')
    .first()
    .setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Notes'),
    });
  const quotes = page.locator('[data-web-shell-composer-quotes]');
  const attachments = page.locator('[data-web-shell-composer-attachments]');
  await expect(quotes).toContainText('The export is ready.');
  await expect(attachments).toContainText('notes.txt');
  await openSkill(page);
  await page.getByRole('button', { name: 'Reference skill' }).click();
  await expect(editor).toHaveText(`/${name} draft42`);
  await expect(quotes).toContainText('The export is ready.');
  await expect(attachments).toContainText('notes.txt');
  expect(daemon.promptRequests()).toHaveLength(0);
});
