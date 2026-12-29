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

test('keeps localized plan approval actions inside their buttons at large text sizes @smoke', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 590, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem('qwen-code-web-shell-font-scale', 'xxlarge');
  });
  const scenario = createWebShellDaemonScenario({
    currentMode: 'plan',
    state: {
      modes: {
        currentModeId: 'plan',
        _meta: { planExecutionMode: 'default' },
      },
    },
    events: [
      {
        id: 1,
        v: 1,
        type: 'permission_request',
        data: {
          requestId: 'plan-approval',
          toolCall: {
            toolCallId: 'exit-plan',
            kind: 'switch_mode',
            title: 'Plan:',
            rawInput: { plan: 'Add a status filter to the task list.' },
            _meta: { toolName: 'exit_plan_mode', titleIsMachine: true },
          },
          options: [
            {
              optionId: 'restore_previous',
              name: 'Execute here',
              kind: 'allow_once',
            },
            {
              optionId: 'execute_in_sub_session',
              name: 'Execute in sub-session',
              kind: 'allow_once',
            },
            {
              optionId: 'cancel',
              name: 'Continue planning',
              kind: 'reject_once',
            },
          ],
        },
      },
    ],
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${scenario.sessionId}?language=ru-RU`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 1 }),
  );

  const actions = page.locator('[data-plan-approval-actions]');
  const target = actions.locator('[data-plan-target-trigger]');
  await expect(actions).toHaveCSS('display', 'grid');
  await target.click();
  await page
    .locator('[data-plan-target-option="execute_in_sub_session"]')
    .click();

  const labels = [
    actions.getByRole('button', {
      name: 'Продолжить планирование',
      exact: true,
    }),
    actions.getByRole('button', {
      name: 'В новой дочерней сессии',
      exact: true,
    }),
  ];
  for (const button of labels) {
    await expect(button).toBeVisible();
    expect(
      await button.evaluate((element) =>
        parseFloat(getComputedStyle(element).fontSize),
      ),
    ).toBeGreaterThanOrEqual(18);
    const label = button.locator('[data-web-shell-option-label]');
    const textFits = await label.evaluate((element) => {
      const buttonBounds = element.closest('button')!.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      const lines = Array.from(range.getClientRects());
      return (
        lines.length > 0 &&
        lines.every(
          (line) =>
            line.left >= buttonBounds.left &&
            line.right <= buttonBounds.right &&
            line.top >= buttonBounds.top &&
            line.bottom <= buttonBounds.bottom,
        )
      );
    });
    expect(
      textFits,
      `The full button label fits: ${await label.innerText()}`,
    ).toBe(true);
  }
  await target.click({ trial: true });
});
