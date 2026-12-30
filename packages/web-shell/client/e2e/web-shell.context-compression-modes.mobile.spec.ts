import { expect, test } from './utils/test';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
} from './utils/mockDaemon';

test('mobile context ring opens a pinned popover with touch-sized compression actions', async ({
  page,
}, testInfo) => {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: 'compress',
          description: 'Compress context',
          input: null,
          _meta: { source: 'builtin-command' },
        },
        {
          name: 'compress-fast',
          description: 'Fast context compression without AI',
          input: null,
          _meta: { source: 'builtin-command' },
        },
      ],
    },
    state: {
      models: {
        currentModelId: 'qwen-test',
        availableModels: [
          { modelId: 'qwen-test', name: 'Qwen Test', contextLimit: 100_000 },
        ],
      },
    },
  });
  const daemon = await installMockDaemon(page, scenario, {
    baseURL: String(testInfo.project.use.baseURL),
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  const connection = await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: connection.sessionId }),
  );
  await expect(page.getByText('Loading...')).toHaveCount(0);
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens: 64_000 } },
      },
    },
  });
  const ring = page.locator('[data-web-shell-context-usage]');
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(ring).toBeVisible();
  await ring.click();
  await expect(popover).toBeVisible();
  await expect(
    popover.getByRole('button', { name: 'Fast compress' }),
  ).toHaveCount(0);
  await popover
    .getByRole('button', {
      name: '+ Add focus instructions (optional)',
      exact: true,
    })
    .click();
  await expect(
    popover.getByRole('textbox', { name: 'Focus instructions' }),
  ).toBeVisible();
  const minTarget = 44 - 0.5;
  const boxes = await popover.locator('button').evaluateAll((buttons) =>
    buttons
      .filter((button) => {
        const style = getComputedStyle(button);
        return (
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          button.getBoundingClientRect().width > 0
        );
      })
      .map((button) => ({
        label: button.textContent?.trim(),
        height: button.getBoundingClientRect().height,
      })),
  );
  expect(boxes.length).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.height, box.label).toBeGreaterThanOrEqual(minTarget);
  }
  await page.screenshot({
    path: testInfo.outputPath('mobile-context-popover-targets.png'),
  });
  const name = 'extension:review-a-very-long-skill-name-on-mobile-devices';
  await page.route('**/session/*/context-usage*', (route) =>
    route.fulfill({
      json: {
        v: 1,
        sessionId: scenario.sessionId,
        workspaceCwd: scenario.workspaceCwd,
        formattedText: '',
        usage: {
          modelName: 'qwen-test',
          totalTokens: 64000,
          contextWindowSize: 100000,
          breakdown: {
            systemPrompt: 1000,
            builtinTools: 0,
            mcpTools: 0,
            memoryFiles: 0,
            skills: 300,
            messages: 62700,
          },
          builtinTools: [],
          mcpTools: [],
          memoryFiles: [],
          skills: [],
          showDetails: true,
          residentSkills: [{ name, bodyTokens: 280 }],
        },
      },
    }),
  );
  await popover.getByRole('button', { name: 'View details' }).click();
  const skill = page.getByText(name, { exact: true });
  await expect(skill).toBeVisible();
  await expect(page.getByText('≈280 tokens')).toBeVisible();
  expect(
    await skill.evaluate(
      (el) => el.parentElement!.scrollWidth <= el.parentElement!.clientWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath('mobile-skill-usage.png'),
  });
});
