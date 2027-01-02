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
  const completedNode = page.locator('[data-workflow-dispatch="completed"]');
  await expect(completedNode).toBeVisible();
  await expect(completedNode.locator('[data-running-ring]')).toHaveCount(0);
  const ring = runningNode.locator('[data-running-ring]');
  await expect(ring).toBeVisible();

  const ringStyle = () =>
    ring.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        width: style.width,
        height: style.height,
        visibility: style.visibility,
        opacity: style.opacity,
        color: style.color,
        strokeWidth: style.strokeWidth,
        animationName: style.animationName,
        animationDuration: style.animationDuration,
        animationPlayState: style.animationPlayState,
        animationIterationCount: style.animationIterationCount,
        animationDirection: style.animationDirection,
        boxWidth: Math.round(rect.width * 100) / 100,
        boxHeight: Math.round(rect.height * 100) / 100,
        clientWidth: (el as SVGSVGElement).clientWidth,
        clientHeight: (el as SVGSVGElement).clientHeight,
        animations: el.getAnimations().map((animation) => ({
          playState: animation.playState,
          name: (animation as CSSAnimation).animationName ?? null,
          duration:
            (animation.effect?.getComputedTiming().duration as
              | number
              | undefined) ?? null,
        })),
        shapes: Array.from(el.querySelectorAll('circle, path'), (shape) => {
          const shapeStyle = getComputedStyle(shape);
          return {
            display: shapeStyle.display,
            visibility: shapeStyle.visibility,
            strokeWidth: shapeStyle.strokeWidth,
          };
        }),
      };
    });
  type RingStyle = Awaited<ReturnType<typeof ringStyle>>;
  const expectVisibleRing = (style: RingStyle) => {
    expect(style.visibility).toBe('visible');
    expect(Number(style.opacity)).toBeGreaterThan(0);
    expect(style.color).not.toBe('rgba(0, 0, 0, 0)');
    expect(style.color).not.toBe('transparent');
    expect(parseFloat(style.strokeWidth)).toBeGreaterThan(0);
    expect(style.shapes).toHaveLength(2);
    for (const shape of style.shapes) {
      expect(shape.display).not.toBe('none');
      expect(shape.visibility).toBe('visible');
      expect(parseFloat(shape.strokeWidth)).toBeGreaterThan(0);
    }
  };
  const expectRunningAnimation = async () => {
    const style = await ringStyle();
    expect(style).toMatchObject({
      width: '9px',
      height: '9px',
      animationName: 'spin',
      animationDuration: '1.15s',
      animationPlayState: 'running',
      animationIterationCount: 'infinite',
      animationDirection: 'normal',
      clientWidth: 9,
      clientHeight: 9,
    });
    expectVisibleRing(style);
    expect(style.animations.length).toBeGreaterThan(0);
    expect(style.animations.every((a) => a.playState === 'running')).toBe(true);
    expect(
      style.animations.some((a) => a.name === 'spin' && a.duration === 1150),
    ).toBe(true);
    return style;
  };
  const expectFrozenRing = async () => {
    const style = await ringStyle();
    expect(style).toMatchObject({
      width: '9px',
      height: '9px',
      boxWidth: 9,
      boxHeight: 9,
      clientWidth: 9,
      clientHeight: 9,
      animationName: 'none',
    });
    expectVisibleRing(style);
    expect(style.animations.some((a) => a.playState === 'running')).toBe(false);
    return style;
  };
  const readRotation = () =>
    ring.evaluate((el) => {
      const transform = getComputedStyle(el).transform;
      const match = /^matrix\(([^)]+)\)$/.exec(transform);
      if (!match) return { transform, pure: false };
      const [a, b, c, d, e, f] = match[1].split(',').map(Number);
      return {
        transform,
        pure:
          Math.abs(a - d) < 0.01 &&
          Math.abs(b + c) < 0.01 &&
          Math.abs(a * a + b * b - 1) < 0.01 &&
          Math.abs(e) < 0.01 &&
          Math.abs(f) < 0.01,
      };
    });

  await expectRunningAnimation();
  const firstRotation = await readRotation();
  expect(firstRotation.pure).toBe(true);
  await expect
    .poll(async () => (await readRotation()).transform)
    .not.toBe(firstRotation.transform);
  expect((await readRotation()).pure).toBe(true);

  await runningNode.hover();
  await expectRunningAnimation();
  await runningNode.evaluate((el) =>
    (el as HTMLElement).focus({ focusVisible: true }),
  );
  await expect(runningNode).toBeFocused();
  expect(await runningNode.evaluate((el) => el.matches(':focus-visible'))).toBe(
    true,
  );
  await expectRunningAnimation();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(async () => (await ringStyle()).animationName).toBe('none');
  await expectFrozenRing();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expectRunningAnimation();

  const transcriptRoot = page.locator('[data-web-shell-root]');
  await expect(transcriptRoot).toHaveCount(1);
  const previousMode = await transcriptRoot.getAttribute(
    'data-transcript-render-mode',
  );
  await transcriptRoot.evaluate((el) =>
    el.setAttribute('data-transcript-render-mode', 'document'),
  );
  await expect.poll(async () => (await ringStyle()).animationName).toBe('none');
  await expectFrozenRing();
  await runningNode.hover();
  await expectFrozenRing();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectFrozenRing();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expectFrozenRing();
  await transcriptRoot.evaluate((el, mode) => {
    if (mode === null) el.removeAttribute('data-transcript-render-mode');
    else el.setAttribute('data-transcript-render-mode', mode);
  }, previousMode);
  await expectRunningAnimation();
});
