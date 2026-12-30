/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test } from '@playwright/test';
import { createWebShellDaemonScenario } from './utils/mockDaemon';
import {
  gotoSession,
  installScenario,
  resolveBaseURL,
} from './visuals/harness';

for (const theme of ['light', 'dark'] as const) {
  test(`@smoke capture only after reviewing the run script (${theme})`, async ({
    page,
  }, info) => {
    const sessionId = 'capture-owner';
    const scenario = createWebShellDaemonScenario({
      sessionId,
      supportedCommands: {
        workflowsEnabled: true,
        workflowToolFeatures: { captureRun: true, retryHistorical: true },
      },
      workflowTasks: [
        {
          kind: 'workflow',
          id: 'wf_abc',
          parentSessionId: sessionId,
          captureAvailable: true,
          label: 'Temporary',
          description: 'One-off run',
          status: 'completed',
          startTime: 1000,
          runtimeMs: 300,
          isBackgrounded: true,
          isHistorical: true,
          currentPhase: null,
          phaseVisits: [],
          dispatches: [],
          agentsDispatched: 0,
          agentsCompleted: 0,
          tokensSpent: 0,
          tokenBudgetTotal: null,
          recentLogs: ['private log'],
          pendingApprovalCount: 0,
        },
      ],
    });
    const daemon = await installScenario(page, scenario, resolveBaseURL(info));
    const requests: unknown[] = [];
    const preview = {
      script: 'return args.items.map(item => item.name);',
      digest: 'abc123',
    };
    await page.route(
      '**/session/capture-owner/tasks/wf_abc/workflow-action*',
      async (route) => {
        const body = route.request().postDataJSON();
        requests.push(body);
        await route.fulfill({
          json:
            body.action === 'preview-run'
              ? { changed: false, preview }
              : { changed: true },
        });
      },
    );
    await gotoSession(page, scenario, daemon, theme);
    await page.getByRole('button', { name: 'Workflows' }).first().click();
    await page.getByRole('tab', { name: /History/ }).click();
    await page
      .getByRole('tabpanel')
      .getByRole('button', { expanded: false })
      .first()
      .click();
    if (theme === 'dark')
      await page.setViewportSize({ width: 390, height: 844 });
    const trigger = page.getByRole('button', { name: 'Save as workflow' });
    await trigger.click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.locator('pre')).toHaveText(preview.script);
    await expect(dialog).not.toContainText('private log');
    await dialog.getByRole('button', { name: /cancel/i }).click();
    await expect(trigger).toBeFocused();
    expect(requests).toEqual([{ action: 'preview-run' }]);
    await trigger.click();
    const input = dialog.getByRole('textbox');
    await input.fill('../bad');
    const save = dialog.getByRole('button', { name: /^save$/i });
    await expect(save).toBeDisabled();
    await input.fill('2026-report');
    await expect(save).toBeDisabled();
    await input.fill('my-report');
    await expect(save).toBeInViewport();
    expect(
      await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth),
    ).toBe(true);
    await page.screenshot({ path: info.outputPath('capture.png') });
    await save.click();
    await expect(dialog.getByRole('status')).toContainText('Saved');
    expect(requests).toEqual([
      { action: 'preview-run' },
      { action: 'preview-run' },
      {
        action: 'save-run',
        capture: { name: 'my-report', digest: preview.digest },
      },
    ]);
  });
}
