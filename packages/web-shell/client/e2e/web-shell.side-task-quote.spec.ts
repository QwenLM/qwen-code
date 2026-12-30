/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';
import {
  completeReplay,
  gotoSession,
  submitLocalCommand,
} from './visuals/harness';

for (const width of [1440, 390]) {
  test(`quote an earlier side-task answer into the parent draft at ${width}px`, async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width, height: 850 });
    const sessionId = 'previous-session';
    const displayName = 'Build check';
    const events = [
      userTextEvent('Check build', { sessionId, id: 1 }),
      assistantTextEvent('Build passed\n/review', { sessionId, id: 2 }),
      turnCompleteEvent('first', { sessionId, id: 3 }),
      userTextEvent('Check tests', { sessionId, id: 4 }),
      assistantTextEvent('Tests passed', { sessionId, id: 5 }),
      turnCompleteEvent('second', { sessionId, id: 6 }),
    ];
    const scenario = createWebShellDaemonScenario({
      branch: { sessionId, displayName, events },
    });
    scenario.capabilities.features.push('session_side_task');
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(baseURL),
    });
    await page.route(`**/session/${scenario.sessionId}/side-task`, (route) =>
      route.fulfill({
        json: {
          ...scenario.sessions[1],
          sessionId,
          displayName,
          parentSessionId: scenario.sessionId,
          attached: false,
          clientId: 'side-client',
          state: scenario.state,
        },
      }),
    );
    await gotoSession(page, scenario, daemon, width === 390 ? 'dark' : 'light');
    const parent = page.locator('[data-web-shell-composer]').first();
    const editor = parent.locator('.cm-content');
    await submitLocalCommand(page, '/btw side Check build');
    await completeReplay(page, daemon, sessionId, events.length);
    const child = page.getByTestId('chat-pane');
    await expect(child).toContainText('Tests passed');
    const quote = page.getByRole('button', { name: 'Quote to main chat' });
    await expect(quote).toHaveCount(2);
    if (width === 1440) {
      await editor.fill('Run parent check');
      await parent.locator('[data-web-shell-composer-submit]').click();
      await expect(
        page.getByRole('button', { name: 'esc to cancel' }).first(),
      ).toBeVisible();
      await editor.click();
      await page.keyboard.type('Keep draft');
      await page.keyboard.press('ControlOrMeta+A');
      await parent
        .locator('input[type=file]')
        .first()
        .setInputFiles({
          name: 'notes.txt',
          mimeType: 'text/plain',
          buffer: Buffer.from('Keep'),
        });
      await expect(parent).toContainText('notes.txt');
    }
    const writes = () =>
      daemon.requests.filter(
        (r) =>
          r.method !== 'GET' &&
          /\/(prompt|cancel|mid-turn-message|pending-prompts)\/?$/.test(r.path),
      );
    const before = writes();
    await quote.first().focus();
    await quote.first().press('Enter');
    await expect(editor).toBeVisible();
    await expect(editor).toContainText('> Side task: Build check');
    await expect(editor).toContainText('> Build passed');
    await expect(editor).toContainText('> /review');
    await expect(editor).not.toContainText('Tests passed');
    if (width === 1440) {
      await expect(
        page.getByRole('button', { name: 'esc to cancel' }).first(),
      ).toBeVisible();
      await expect(editor).toContainText('Keep draft');
      await expect(parent).toContainText('notes.txt');
      await expect(child.locator('.cm-content')).not.toContainText(
        'Build passed',
      );
    } else await expect(child).not.toBeVisible();
    await editor.click();
    await page.keyboard.type('edit');
    await expect(editor).toContainText('edit');
    expect(writes()).toEqual(before);
  });
}
