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

for (const theme of ['dark', 'light'] as const) {
  test(`workflow running ring stays 9px and freezes in document mode (${theme}) @smoke`, async ({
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
    await page.goto(`/session/${scenario.sessionId}?theme=${theme}`);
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
        const alphaOf = (color: string) => {
          const canvas = document.createElement('canvas');
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext('2d')!;
          context.fillStyle = color;
          context.fillRect(0, 0, 1, 1);
          return context.getImageData(0, 0, 1, 1).data[3] ?? 0;
        };
        let ancestorsVisible = true;
        for (
          let ancestor = el.parentElement;
          ancestor;
          ancestor = ancestor.parentElement
        ) {
          const ancestorStyle = getComputedStyle(ancestor);
          if (
            Number(ancestorStyle.opacity) === 0 ||
            ancestorStyle.visibility === 'hidden' ||
            ancestorStyle.display === 'none' ||
            ancestorStyle.filter !== 'none' ||
            ancestorStyle.clipPath !== 'none' ||
            ancestorStyle.maskImage !== 'none'
          ) {
            ancestorsVisible = false;
            break;
          }
        }
        return {
          width: style.width,
          height: style.height,
          visibility: style.visibility,
          opacity: style.opacity,
          color: style.color,
          colorAlpha: alphaOf(style.color),
          strokeWidth: style.strokeWidth,
          filter: style.filter,
          clipPath: style.clipPath,
          maskImage: style.maskImage,
          transformOrigin: style.transformOrigin,
          animationTimingFunction: style.animationTimingFunction,
          animationName: style.animationName,
          animationDuration: style.animationDuration,
          animationPlayState: style.animationPlayState,
          animationIterationCount: style.animationIterationCount,
          animationDirection: style.animationDirection,
          boxWidth: Math.round(rect.width * 100) / 100,
          boxHeight: Math.round(rect.height * 100) / 100,
          clientWidth: (el as SVGSVGElement).clientWidth,
          clientHeight: (el as SVGSVGElement).clientHeight,
          ancestorsVisible,
          animations: el.getAnimations().map((animation) => ({
            playState: animation.playState,
            name: (animation as CSSAnimation).animationName ?? null,
            duration:
              (animation.effect?.getComputedTiming().duration as
                | number
                | undefined) ?? null,
          })),
          shapes: Array.from(
            el.querySelectorAll(
              'circle, ellipse, line, path, polygon, polyline, rect',
            ),
            (shape) => {
              const shapeStyle = getComputedStyle(shape);
              const shapeRect = shape.getBoundingClientRect();
              return {
                display: shapeStyle.display,
                visibility: shapeStyle.visibility,
                opacity: shapeStyle.opacity,
                stroke: shapeStyle.stroke,
                strokeAlpha: alphaOf(shapeStyle.stroke),
                strokeOpacity: shapeStyle.strokeOpacity,
                strokeWidth: shapeStyle.strokeWidth,
                strokeDasharray: shapeStyle.strokeDasharray,
                fill: shapeStyle.fill,
                filter: shapeStyle.filter,
                clipPath: shapeStyle.clipPath,
                maskImage: shapeStyle.maskImage,
                width: Math.round(shapeRect.width * 100) / 100,
                height: Math.round(shapeRect.height * 100) / 100,
              };
            },
          ),
        };
      });
    type RingStyle = Awaited<ReturnType<typeof ringStyle>>;
    const expectVisibleRing = (style: RingStyle) => {
      expect(style.visibility).toBe('visible');
      expect(Number(style.opacity)).toBeGreaterThan(0);
      expect(style.ancestorsVisible).toBe(true);
      expect(style.color).not.toBe('rgba(0, 0, 0, 0)');
      expect(style.color).not.toBe('transparent');
      expect(style.colorAlpha).toBeGreaterThan(0);
      expect(style.filter).toBe('none');
      expect(style.clipPath).toBe('none');
      expect(style.maskImage).toBe('none');
      expect(parseFloat(style.strokeWidth)).toBeGreaterThanOrEqual(1.7);
      expect(style.shapes.length).toBeGreaterThan(0);
      for (const shape of style.shapes) {
        expect(shape.display).not.toBe('none');
        expect(shape.visibility).toBe('visible');
        expect(Number(shape.opacity)).toBeGreaterThan(0);
        expect(Number(shape.strokeOpacity)).toBeGreaterThan(0);
        expect(shape.stroke).not.toBe('rgba(0, 0, 0, 0)');
        expect(shape.stroke).not.toBe('transparent');
        expect(shape.stroke).not.toBe('none');
        expect(shape.strokeAlpha).toBeGreaterThan(0);
        expect(shape.strokeDasharray).toBe('none');
        expect(shape.filter).toBe('none');
        expect(shape.clipPath).toBe('none');
        expect(shape.maskImage).toBe('none');
        expect(parseFloat(shape.strokeWidth)).toBeGreaterThanOrEqual(1.7);
        expect(shape.fill).toBe('none');
        expect(shape.width > 0 || shape.height > 0).toBe(true);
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
      expect(style.animations.every((a) => a.playState === 'running')).toBe(
        true,
      );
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
      expect(style.animations.some((a) => a.playState === 'running')).toBe(
        false,
      );
      return style;
    };
    const readRotation = () =>
      ring.evaluate((el) => {
        const style = getComputedStyle(el);
        const transform = style.transform;
        const match = /^matrix\(([^)]+)\)$/.exec(transform);
        const animations = el.getAnimations();
        const animation =
          animations.find(
            (candidate) => (candidate as CSSAnimation).animationName === 'spin',
          ) ?? animations[0];
        const time =
          animation && typeof animation.currentTime === 'number'
            ? animation.currentTime
            : null;
        if (!match) {
          return {
            transform,
            pure: false,
            angle: null,
            time,
            origin: style.transformOrigin,
            timing: style.animationTimingFunction,
          };
        }
        const [a, b, c, d, e, f] = match[1].split(',').map(Number);
        return {
          transform,
          pure:
            Math.abs(a - d) < 0.01 &&
            Math.abs(b + c) < 0.01 &&
            Math.abs(a * a + b * b - 1) < 0.01 &&
            Math.abs(e) < 0.01 &&
            Math.abs(f) < 0.01,
          angle: Math.atan2(b, a) * (180 / Math.PI),
          time,
          origin: style.transformOrigin,
          timing: style.animationTimingFunction,
        };
      });

    await expectRunningAnimation();
    const firstRotation = await readRotation();
    expect(firstRotation.pure).toBe(true);
    expect(firstRotation.origin).toMatch(/^(4\.5px 4\.5px|50% 50%)$/);
    expect(firstRotation.timing).toBe('linear');
    await expect
      .poll(async () => {
        const next = await readRotation();
        if (next.time === null || firstRotation.time === null) return 0;
        return next.time - firstRotation.time;
      })
      .toBeGreaterThan(575);
    const secondRotation = await readRotation();
    expect(secondRotation.pure).toBe(true);
    expect(secondRotation.transform).not.toBe(firstRotation.transform);
    const elapsed = secondRotation.time! - firstRotation.time!;
    const expectedDelta = ((elapsed % 1150) / 1150) * 360;
    const actualDelta =
      (secondRotation.angle! - firstRotation.angle! + 360) % 360;
    const angularError = Math.min(
      Math.abs(actualDelta - expectedDelta),
      360 - Math.abs(actualDelta - expectedDelta),
    );
    expect(angularError).toBeLessThan(Math.max(2, expectedDelta * 0.02));

    await runningNode.hover();
    await expectRunningAnimation();
    await runningNode.evaluate((el) =>
      (el as HTMLElement).focus({ focusVisible: true }),
    );
    await expect(runningNode).toBeFocused();
    expect(
      await runningNode.evaluate((el) => el.matches(':focus-visible')),
    ).toBe(true);
    await expectRunningAnimation();

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(async () => (await ringStyle()).animationName)
      .toBe('none');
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
    await expect
      .poll(async () => (await ringStyle()).animationName)
      .toBe('none');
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

    await page.setViewportSize({ width: 640, height: 900 });
    await expect(runningNode).toBeVisible();
    await expectRunningAnimation();
    const narrowRotation = await readRotation();
    expect(narrowRotation.pure).toBe(true);
    expect(narrowRotation.origin).toMatch(/^(4\.5px 4\.5px|50% 50%)$/);
    expect(narrowRotation.timing).toBe('linear');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect
      .poll(async () => (await ringStyle()).animationName)
      .toBe('none');
    await expectFrozenRing();
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await expectRunningAnimation();
  });
}
