/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, type Page } from './test';
import {
  assistantTextEvent,
  createWebShellDaemonScenario,
  installMockDaemon,
  turnCompleteEvent,
  userTextEvent,
} from './mockDaemon';
import {
  completeReplay,
  gotoSession,
  type VisualTheme,
} from '../visuals/harness';

export async function openSideTaskAnswers(
  page: Page,
  baseURL: string,
  theme: VisualTheme,
) {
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
  const daemon = await installMockDaemon(page, scenario, { baseURL });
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
  await gotoSession(page, scenario, daemon, theme);
  const parent = page.locator('[data-web-shell-composer]').first();
  await parent
    .locator('.cm-content, textarea[data-web-shell-composer-editor]')
    .fill('/btw side Check build');
  await parent.locator('[data-web-shell-composer-submit]').click();
  await completeReplay(page, daemon, sessionId, events.length);
  const child = page.getByTestId('chat-pane');
  await expect(child).toContainText('Tests passed');
  const quote = page.getByRole('button', { name: 'Quote to main chat' });
  await expect(quote).toHaveCount(2);
  const writes = () =>
    daemon.requests.filter(
      (r) =>
        r.method !== 'GET' &&
        /\/(prompt|cancel|mid-turn-message|pending-prompts)\/?$/.test(r.path),
    );
  return { parent, child, quote, writes };
}
