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
  sessionUpdateEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      hasTouch: touch,
      viewport: touch
        ? { width: 390, height: 844 }
        : { width: 1440, height: 900 },
    });
    test('Agent details show recorded skill requests on replay', async ({
      page,
    }) => {
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('Review the change', { id: 1 }),
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call',
              toolCallId: 'parent-a',
              title: 'Agent',
              rawInput: {
                description: 'Inspect dependencies',
                subagent_type: 'explore',
              },
              _meta: { toolName: 'agent' },
            },
            2,
          ),
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'parent-a',
              status: 'completed',
              _meta: { toolName: 'agent' },
              rawOutput: {
                type: 'task_execution',
                status: 'completed',
                subagentName: 'explore',
                skillCalls: Array.from({ length: 33 }, (_, i) => ({
                  callId: `private-${i}`,
                  skill:
                    i === 2
                      ? 'a'.repeat(128)
                      : i < 25
                        ? 'review'
                        : `skill-${i}`,
                  args: 'private-arguments',
                })),
              },
            },
            3,
          ),
          turnCompleteEvent('review', { id: 4 }),
        ],
      });
      const daemon = await installMockDaemon(page, scenario);
      await page.route('**/session/*/subagents/parent-a', (route) =>
        route.fulfill({ json: { sessionId: 'child-a', status: 'completed' } }),
      );
      await page.route('**/session/child-a/load', (route) =>
        route.fulfill({
          json: {
            sessionId: 'child-a',
            workspaceCwd: scenario.workspaceCwd,
            attached: true,
            clientId: 'detail-a',
            hasActivePrompt: false,
            state: scenario.state,
            compactedReplay: [],
            liveJournal: [],
            lastEventId: 0,
          },
        }),
      );
      await page.goto(
        `/session/${scenario.sessionId}?theme=${touch ? 'dark' : 'light'}`,
      );
      await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: 4,
        }),
      );
      const agent = page
        .getByRole('button', { name: /Inspect dependencies/i })
        .first();
      if (touch) await agent.tap();
      else await agent.click();
      await expect(page.getByTestId('subagent-overview-bar')).toBeVisible();
      const requests = page.getByLabel('Recorded skill requests');
      await expect(requests).toBeVisible();
      await expect(requests).toContainText('skill-31');
      await expect(requests).not.toContainText(/private|skill-32/);
      expect((await requests.innerText()).match(/review/g)).toHaveLength(1);
      expect(
        await requests.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      const lastRequest = requests.getByText('skill-31', { exact: true });
      await expect(lastRequest).not.toBeInViewport();
      await page.screenshot({ path: test.info().outputPath('requests.png') });
      if (touch) {
        const box = await requests.boundingBox();
        if (!box) throw new Error('Missing skill requests');
        const cdp = await page.context().newCDPSession(page);
        const x = box.x + box.width / 2;
        const y = box.y + box.height - 4;
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchStart',
          touchPoints: [{ x, y }],
        });
        for (let offset = 10; offset < y; offset += 10) {
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x, y: y - offset }],
          });
        }
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchEnd',
          touchPoints: [],
        });
        await cdp.detach();
      } else {
        await page.getByRole('button', { name: 'Toggle right panel' }).focus();
        await page.keyboard.press('Tab');
        await expect(requests).toBeFocused();
        await page.keyboard.press('End');
      }
      await expect(lastRequest).toBeInViewport();
    });
  });
}
