/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonSessionWorkflowTaskStatus } from '@qwen-code/sdk/daemon';
import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  toolCallEvent,
  turnCompleteEvent,
  userTextEvent,
} from './utils/mockDaemon';

test.use({ viewport: { width: 1600, height: 1000 } });

test('workflow running ring stays 9px and freezes in document mode @smoke', async ({
  page,
}, testInfo) => {
  const now = Date.now();
  const task: DaemonSessionWorkflowTaskStatus = {
    kind: 'workflow',
    id: 'workflow-ring',
    toolUseId: 'workflow-call',
    label: 'Ring workflow',
    description: 'Check the running ring',
    status: 'running',
    startTime: now - 5000,
    runtimeMs: 5000,
    isBackgrounded: true,
    currentPhase: 'Compose',
    phaseVisits: [
      { id: 'compose', index: 0, title: 'Compose', startedAt: now - 5000 },
    ],
    dispatches: [
      {
        id: 'running',
        phaseVisitId: 'compose',
        label: 'Running step',
        prompt: 'Run',
        status: 'running',
        subagentId: 'agent-running',
        dependsOn: [],
        queuedAt: now - 5000,
        startedAt: now - 5000,
      },
      {
        id: 'completed',
        phaseVisitId: 'compose',
        label: 'Done step',
        prompt: 'Done',
        status: 'completed',
        subagentId: 'agent-completed',
        dependsOn: [],
        queuedAt: now - 5000,
        startedAt: now - 5000,
        endedAt: now - 4000,
      },
    ],
    agentsDispatched: 2,
    agentsCompleted: 1,
    tokensSpent: 100,
    tokenBudgetTotal: null,
    recentLogs: [],
    pendingApprovalCount: 0,
    pendingApprovals: [],
  };
  const scenario = createWebShellDaemonScenario({
    supportedCommands: { workflowsEnabled: true, savedWorkflows: [] },
    workflowTasks: [task],
    events: [
      userTextEvent('Check the workflow ring.', { id: 1 }),
      toolCallEvent(
        'workflow-call',
        'workflow',
        { name: 'Ring workflow' },
        { id: 2, rawOutput: { runId: task.id } },
      ),
      turnCompleteEvent('ring', { id: 3 }),
    ],
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${scenario.sessionId}?theme=dark`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId, replayedCount: 3 }),
  );
  const runningNode = page.locator('[data-workflow-dispatch="running"]');
  if ((await runningNode.count()) === 0) {
    await page
      .getByRole('button', { name: 'Workflow', exact: true })
      .first()
      .click();
  }
  await expect(runningNode).toBeVisible();
  const ring = runningNode.locator('[data-running-ring]');
  await expect(ring).toBeVisible();
  await expect(
    page.locator('[data-workflow-dispatch="completed"] [data-running-ring]'),
  ).toHaveCount(0);

  const ringStyle = () =>
    ring.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        width: style.width,
        height: style.height,
        animationName: style.animationName,
        animationDuration: style.animationDuration,
        boxWidth: Math.round(rect.width * 100) / 100,
        boxHeight: Math.round(rect.height * 100) / 100,
        clientWidth: (el as SVGSVGElement).clientWidth,
        clientHeight: (el as SVGSVGElement).clientHeight,
      };
    });
  const running = await ringStyle();
  expect(running).toMatchObject({
    width: '9px',
    height: '9px',
    animationDuration: '1.15s',
    clientWidth: 9,
    clientHeight: 9,
  });
  expect(running.animationName).not.toBe('none');

  await runningNode.hover();
  await runningNode.focus();
  const hovered = await ringStyle();
  expect(hovered).toMatchObject({
    width: '9px',
    height: '9px',
    clientWidth: 9,
    clientHeight: 9,
  });
  expect(hovered.animationName).not.toBe('none');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await ringStyle()).animationName).toBe('none');
  expect((await ringStyle()).width).toBe('9px');
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect
    .poll(async () => (await ringStyle()).animationName)
    .not.toBe('none');

  const transcriptRoot = page.locator('[data-web-shell-root]').first();
  await expect(transcriptRoot).toHaveCount(1);
  const previousMode = await transcriptRoot.getAttribute(
    'data-transcript-render-mode',
  );
  await transcriptRoot.evaluate((el) =>
    el.setAttribute('data-transcript-render-mode', 'document'),
  );
  await expect.poll(async () => (await ringStyle()).animationName).toBe('none');
  const frozen = await ringStyle();
  expect(frozen).toMatchObject({
    width: '9px',
    height: '9px',
    boxWidth: 9,
    boxHeight: 9,
  });
  await runningNode.hover();
  expect((await ringStyle()).animationName).toBe('none');
  await transcriptRoot.evaluate((el, mode) => {
    if (mode === null) el.removeAttribute('data-transcript-render-mode');
    else el.setAttribute('data-transcript-render-mode', mode);
  }, previousMode);
  await expect
    .poll(async () => (await ringStyle()).animationName)
    .not.toBe('none');
});
