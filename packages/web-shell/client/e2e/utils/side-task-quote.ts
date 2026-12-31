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

interface OpenSideTaskAnswersOptions {
  sessionId?: string;
  displayName?: string;
  clientId?: string;
  answers?: readonly string[];
}

export async function openSideTaskAnswers(
  page: Page,
  baseURL: string,
  theme: VisualTheme,
  options: OpenSideTaskAnswersOptions = {},
) {
  const sessionId = options.sessionId ?? 'previous-session';
  const displayName = options.displayName ?? 'Build check';
  const clientId = options.clientId ?? 'side-client';
  const answers = options.answers ?? ['Build passed\n/review', 'Tests passed'];
  const events = answers.flatMap((answer, index) => [
    userTextEvent(index === 0 ? 'Check build' : `Check ${index + 1}`, {
      sessionId,
      id: index * 3 + 1,
    }),
    assistantTextEvent(answer, { sessionId, id: index * 3 + 2 }),
    turnCompleteEvent(`turn-${index + 1}`, { sessionId, id: index * 3 + 3 }),
  ]);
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
        clientId,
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
  await expect(child).toContainText(answers[answers.length - 1]!);
  const quote = page.getByRole('button', { name: 'Quote to main chat' });
  await expect(quote).toHaveCount(answers.length);
  const writes = () =>
    daemon.requests.filter((request) => {
      if (request.method === 'GET') return false;
      const path = request.path.split('?')[0] ?? '';
      return /\/(prompt|cancel|mid-turn-message|mid-turn-messages(?:\/[^/]+)?|pending-prompts(?:\/[^/]+)?|side-task(?:\/[^/]+)?)$/.test(
        path,
      );
    });
  return { parent, child, quote, writes };
}
