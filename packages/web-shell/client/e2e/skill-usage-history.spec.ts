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
  userTextEvent,
} from './utils/mockDaemon';

for (const touch of [false, true]) {
  test.describe(touch ? 'touch' : 'desktop', () => {
    test.use({
      hasTouch: touch,
      isMobile: touch,
      viewport: touch
        ? { width: 375, height: 812 }
        : { width: 1280, height: 800 },
      colorScheme: touch ? 'dark' : 'light',
    });
    test('skill call history', async ({ page, baseURL }, info) => {
      const name = 'probe-history';
      const scenario = createWebShellDaemonScenario({
        events: [
          userTextEvent('History turn', { id: 1 }),
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call',
              toolCallId: 'history-2',
              status: 'in_progress',
              rawInput: { skill: name, args: 'private-value' },
              _meta: { toolName: 'skill' },
            },
            2,
          ),
          sessionUpdateEvent(
            {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: '' },
              _meta: {
                timing: {
                  kind: 'tool',
                  callId: 'history-2',
                  toolName: 'skill',
                  toolStatus: 'success',
                  durationMs: 37,
                },
              },
            },
            3,
          ),
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'history-2',
              status: 'completed',
              _meta: { toolName: 'skill', skillActivation: { kind: 'loaded' } },
            },
            4,
          ),
        ],
        supportedCommands: { availableSkills: [name] },
        skills: {
          skills: [
            {
              kind: 'skill',
              name,
              description: 'History probe',
              level: 'user',
              status: 'ok',
              modelInvocable: true,
            },
          ],
        },
      });
      const daemon = await installMockDaemon(page, scenario, { baseURL });
      await page.goto(`/session/${scenario.sessionId}?lang=en`);
      await daemon.sse.waitForConnection(scenario.sessionId);
      await daemon.sendEvent(
        sessionUpdateEvent(
          {
            sessionUpdate: 'tool_call',
            toolCallId: 'history-3',
            toolName: 'skill',
            title: 'skill',
            kind: 'other',
            status: 'failed',
            rawInput: { skill: name, args: 'private-value' },
          },
          5,
        ),
      );
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: scenario.events.length,
        }),
      );
      const turn = page.getByText('History turn', { exact: true }).first();
      await expect(turn).toBeVisible();
      const button = (name: string) =>
        page.getByRole('button', { name, exact: true });
      if (touch) {
        await button('Toggle menu').tap();
        await button('Main navigation').tap();
        await page.getByText('Plugins', { exact: true }).tap();
      } else {
        await button('Plugins').click();
      }
      await page.getByRole('tab', { name: 'Skills' }).click();
      await button(name).click();
      await expect(
        page.getByText('History probe', { exact: true }),
      ).toBeVisible();
      const history = page.getByRole('region', { name: 'Call history' });
      await expect(history).toContainText(
        'Attempts: 2 · Succeeded: 1 · Failed: 1',
      );
      await expect(history.getByRole('listitem')).toHaveText([
        '#2FailedNo timing',
        '#1Loaded37 ms',
      ]);
      await expect(history).not.toContainText('private-value');
      await history.scrollIntoViewIfNeeded();
      expect(
        await history.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
      await page.screenshot({ path: info.outputPath('history.png') });
      await history.getByRole('button').click();
      await expect(turn).toBeVisible();
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
