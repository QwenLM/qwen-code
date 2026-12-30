/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from './utils/test';
import {
  DEFAULT_DAEMON_CAPABILITIES_FEATURES,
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
      isMobile: touch,
      viewport: touch
        ? { width: 375, height: 812 }
        : { width: 1280, height: 800 },
      colorScheme: touch ? 'dark' : 'light',
    });
    test('Skill failure recovery', async ({ page }, info) => {
      const name = 'probe-recovery';
      const scenario = createWebShellDaemonScenario({
        capabilities: {
          features: [
            ...DEFAULT_DAEMON_CAPABILITIES_FEATURES,
            'session_generation',
          ],
        },
        supportedCommands: {
          availableCommands: [
            { name, description: 'Probe', _meta: { source: 'skill' } },
          ],
          availableSkills: [name],
        },
      });
      const daemon = await installMockDaemon(page, scenario, {
        baseURL: String(info.project.use.baseURL),
      });
      await page.goto(`/session/${scenario.sessionId}`);
      await daemon.sse.waitForConnection(scenario.sessionId);
      const fail = (id: number, skill: string) =>
        daemon.sendEvent(
          sessionUpdateEvent(
            {
              sessionUpdate: 'tool_call',
              toolCallId: `s6-${id}`,
              toolName: 'skill',
              title: 'skill',
              kind: 'other',
              status: 'failed',
              rawInput: { skill, args: ['private-value'] },
              rawOutput: 'disabled private-value',
            },
            id,
          ),
        );
      await daemon.sendEvent(userTextEvent('History', { id: 1 }));
      await fail(2, name);
      await daemon.sendEvent(
        replayCompleteEvent({
          sessionId: scenario.sessionId,
          replayedCount: 2,
        }),
      );
      await expect(
        page.getByText('History', { exact: true }).first(),
      ).toBeVisible();
      await daemon.sendEvent(userTextEvent('Current', { id: 3 }));
      await fail(4, name);
      const summaries = page.getByRole('button', { name: /Skill.*probe/ });
      await summaries.last().click();
      const row = (id: number) =>
        page.locator(`[data-transcript-tool-call-id="s6-${id}"]`);
      await expect(row(4)).toContainText('Skill arguments must be text.');
      await expect(row(4)).not.toContainText('private-value');
      const edit = row(4).getByRole('button', { name: 'Edit invocation' });
      await expect(edit).toBeVisible();
      await page.getByRole('button', { name: 'Expand steps' }).first().click();
      await expect(summaries).toHaveCount(2);
      await summaries.first().click();
      await expect(row(2)).toContainText('Skill arguments must be text.');
      await expect(row(2)).not.toContainText('Edit invocation');
      await expect(row(2)).not.toContainText('Manage skills');
      await edit.evaluate((button) =>
        button.scrollIntoView({ block: 'center' }),
      );
      await expect(edit).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: info.outputPath('failure.png') });
      await edit.click();
      const editor = page
        .locator(
          touch
            ? 'textarea:visible'
            : '[data-web-shell-composer-editor] .cm-content',
        )
        .first();
      if (touch) await expect(editor).toHaveValue(`/${name} `);
      else await expect(editor).toHaveText(`/${name}`);
      await daemon.sendEvent(turnCompleteEvent('current', { id: 5 }));
      await expect(
        page.getByRole('button', { name: 'esc to cancel' }),
      ).toHaveCount(0);
      // Suggestions are rescheduled on turn settlement with a 700 ms debounce.
      await page.waitForTimeout(1500);
      expect(
        daemon.requests.filter(
          ({ method, path }) =>
            method === 'POST' &&
            path === `/session/${scenario.sessionId}/generate`,
        ).length,
      ).toBe(0);
      await editor.fill('keep');
      await edit.click();
      if (touch) await expect(editor).toHaveValue('keep');
      else await expect(editor).toHaveText('keep');
      if (touch) {
        await page.evaluate(() => window.dispatchEvent(new Event('offline')));
        await expect(edit).toHaveCount(0);
        await expect(row(4)).toContainText('Skill arguments must be text.');
        await expect(editor).toHaveValue('keep');
        expect(daemon.promptRequests()).toHaveLength(0);
        return;
      }
      await fail(6, 'missing');
      await page
        .getByRole('button', { name: 'Manage skills', exact: true })
        .click();
      await expect(
        page.getByRole('heading', { name: 'Skills', exact: true }),
      ).toBeVisible();
      expect(daemon.promptRequests()).toHaveLength(0);
    });
  });
}
