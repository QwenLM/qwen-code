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
  sessionUpdateEvent,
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
    assistantTextEvent('Build ', { sessionId, id: 2 }),
    sessionUpdateEvent(
      {
        sessionId,
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Background task completed' },
        _meta: {
          source: 'background_task_completed',
          qwenDiscreteMessage: true,
          backgroundTask: {
            taskId: 'build',
            kind: 'shell',
            status: 'completed',
          },
        },
      },
      3,
    ),
    assistantTextEvent('passed\n/review', { sessionId, id: 4 }),
    turnCompleteEvent('first', { sessionId, id: 5 }),
    userTextEvent('Check tests', { sessionId, id: 6 }),
    assistantTextEvent('Tests passed', { sessionId, id: 7 }),
    turnCompleteEvent('second', { sessionId, id: 8 }),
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
  await expect(child.locator('[data-assistant-body]')).toHaveText([
    'Build',
    'passed /review',
    'Tests passed',
  ]);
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
