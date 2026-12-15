import { expect, test, type Page, type TestInfo } from './utils/test';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

async function setupContextPopover(page: Page, testInfo: TestInfo) {
  await page.setViewportSize({ width: 1440, height: 900 });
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
  let used = 64_000;
  const reading = (): DaemonSessionContextUsageStatus => ({
    v: 1,
    sessionId: scenario.sessionId,
    workspaceCwd: scenario.workspaceCwd,
    formattedText: '',
    usage: {
      modelName: 'Qwen Test',
      totalTokens: used,
      contextWindowSize: 100_000,
      breakdown: {
        systemPrompt: 5_000,
        builtinTools: 5_000,
        mcpTools: 0,
        memoryFiles: 0,
        skills: 0,
        messages: used - 10_000,
        freeSpace: 90_000 - used,
        autocompactBuffer: 10_000,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: false,
    },
  });
  await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
    route.fulfill({ json: reading() }),
  );
  const submitted: Array<Record<string, unknown>> = [];
  let failPrompt = false;
  await page.route(/\/session\/[^/]+\/prompt$/, (route) => {
    submitted.push(route.request().postDataJSON());
    if (failPrompt) {
      return route.fulfill({
        status: 500,
        json: { error: { message: 'Compression route failed' } },
      });
    }
    return route.fulfill({
      status: 202,
      json: { promptId: `compression-${submitted.length}`, lastEventId: 20 },
    });
  });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await daemon.sse.waitForConnection(scenario.sessionId);
  await daemon.sendEvent(
    replayCompleteEvent({ sessionId: scenario.sessionId }),
  );
  await daemon.sendEvent({
    id: 20,
    v: 1,
    type: 'session_update',
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens: used } },
      },
    },
  });
  const ring = page.locator('[data-web-shell-context-usage]');
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(ring).toHaveAttribute('aria-label', '64.0% context used');
  return {
    scenario,
    daemon,
    submitted,
    ring,
    popover,
    setUsed(value: number) {
      used = value;
    },
    failPrompt() {
      failPrompt = true;
    },
  };
}

test('context ring click pins the popover and fast compression settles noop @smoke', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, submitted, ring, popover } =
    await setupContextPopover(page, testInfo);

  // Click pins regardless of pointer leave; Escape closes and restores focus.
  await ring.click();
  await expect(popover).toBeVisible();
  await ring.evaluate((element) => (element as HTMLElement).blur());
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
  await expect(popover).toBeVisible();
  await ring.focus();
  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(ring).toBeFocused();

  // A hover preview promotes to pinned on click instead of closing.
  await page.mouse.move(5, 5);
  await ring.hover();
  await expect(popover).toBeVisible();
  await ring.click();
  await ring.evaluate((element) => (element as HTMLElement).blur());
  await page.mouse.move(5, 5);
  await page.waitForTimeout(250);
  await expect(popover).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('context-popover-pinned.png'),
  });
  await ring.click();
  await expect(popover).toBeHidden();

  // Fast compression sends /compress-fast and reports a transcript noop.
  await ring.click();
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('No model call');
  await popover
    .getByRole('button', { name: 'Fast compress', exact: true })
    .click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({
    prompt: [{ type: 'text', text: '/compress-fast' }],
  });
  const slashChunk = (
    id: number,
    text: string,
    contextCompression: Record<string, unknown>,
  ) => ({
    id,
    v: 1 as const,
    type: 'session_update' as const,
    data: {
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
        _meta: {
          source: 'slash_command',
          qwenTranscript: { sourceRecordIds: ['fast-record'] },
          contextCompression,
        },
      },
    },
  });
  await daemon.sendEvent(
    slashChunk(21, 'Compressing context (fast)...', {
      phase: 'progress',
    }),
  );
  await daemon.sendEvent(
    slashChunk(22, 'No compression needed.', { phase: 'noop' }),
  );
  await daemon.sendEvent(
    turnCompleteEvent('compression-1', { sessionId: scenario.sessionId }),
  );
  await expect(popover.getByRole('status')).toHaveText(
    'No compression needed.',
  );
  await expect(popover.getByRole('status')).not.toContainText(
    'Compression completed',
  );
});

test('focus instructions pin the form, submit one /compress line, and slash hints show @smoke', async ({
  page,
}, testInfo) => {
  const { scenario, daemon, submitted, ring, popover, setUsed } =
    await setupContextPopover(page, testInfo);

  // Start from an unpinned hover preview: expanding the form must pin the card,
  // and only a pinned card closes on a second ring click.
  await page.mouse.move(5, 5);
  await ring.hover();
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', {
      name: '+ Add focus instructions (optional)',
      exact: true,
    })
    .click();
  await ring.click();
  await expect(popover).toBeHidden();
  await ring.click();
  await expect(popover).toBeVisible();
  const textarea = popover.getByRole('textbox', {
    name: 'Focus instructions',
  });
  await expect(textarea).toBeVisible();
  await textarea.fill('a'.repeat(1601));
  await expect(popover).toContainText('1601 / 2000');
  await textarea.fill('Keep the API notes');
  await page.screenshot({
    path: testInfo.outputPath('context-focus-instructions.png'),
  });
  await textarea.press('Enter');
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0]).toMatchObject({
    prompt: [{ type: 'text', text: '/compress Keep the API notes' }],
  });
  setUsed(20_000);
  await daemon.sendEvent(
    turnCompleteEvent('compression-1', { sessionId: scenario.sessionId }),
  );
  await expect(popover.getByRole('status')).toHaveText(
    'Compression completed. Context usage refreshed.',
  );
  await expect(textarea).toBeHidden();
  await expect(ring).toHaveAttribute('aria-label', '20.0% context used');

  // Built-in /compress advertises a localized argument hint; /compress-fast
  // does not.
  const editor = page.locator(
    '[data-web-shell-composer-surface] .cm-content[contenteditable="true"]',
  );
  await editor.click();
  await editor.fill('/compress');
  const menu = page.locator('[data-web-shell-slash-menu]');
  await expect(menu).toBeVisible();
  const compressOption = menu
    .locator('[role="option"]')
    .filter({ hasText: '/compress' })
    .filter({ hasNotText: '/compress-fast' })
    .first();
  await expect(compressOption).toContainText('[focus instructions]');
  const fastOption = menu
    .locator('[role="option"]')
    .filter({ hasText: '/compress-fast' })
    .first();
  await expect(fastOption).not.toContainText('[focus instructions]');
  await page.screenshot({
    path: testInfo.outputPath('compress-slash-argument-hint.png'),
  });

  await page.keyboard.press('Escape');
  await editor.fill('');
  await ring.click();
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', { name: 'View details', exact: true })
    .click();
  await expect(page.locator('aside[aria-label="Right panel"]')).toBeVisible();
});

test('failed compression keeps the focus instructions and open form @smoke', async ({
  page,
}, testInfo) => {
  const { submitted, ring, popover, failPrompt } = await setupContextPopover(
    page,
    testInfo,
  );
  failPrompt();
  await ring.click();
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', {
      name: '+ Add focus instructions (optional)',
      exact: true,
    })
    .click();
  const textarea = popover.getByRole('textbox', {
    name: 'Focus instructions',
  });
  await textarea.fill('Keep the API notes');
  await textarea.press('Enter');
  await expect.poll(() => submitted.length).toBe(1);
  await expect(popover.getByRole('alert')).toHaveText(
    'Compression failed. You can try again.',
  );
  await expect(textarea).toBeVisible();
  await expect(textarea).toHaveValue('Keep the API notes');
  await expect(
    popover.getByRole('button', { name: 'Hide focus instructions' }),
  ).toHaveAttribute('aria-expanded', 'true');
});
