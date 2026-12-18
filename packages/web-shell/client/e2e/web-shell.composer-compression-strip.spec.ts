/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { devices, expect, test } from './utils/test';
import type { DaemonSessionContextUsageStatus } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  replayCompleteEvent,
  turnCompleteEvent,
} from './utils/mockDaemon';

test.setTimeout(120_000);

function reading(
  scenario: { sessionId: string; workspaceCwd: string },
  used: number,
): DaemonSessionContextUsageStatus {
  return {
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
        messages: Math.max(0, used - 10_000),
        freeSpace: Math.max(0, 90_000 - used),
        autocompactBuffer: 10_000,
      },
      builtinTools: [],
      mcpTools: [],
      memoryFiles: [],
      skills: [],
      showDetails: false,
    },
  };
}

async function prepareContextCompression(
  page: import('@playwright/test').Page,
  baseURL: string,
  initialUsed = 84_200,
) {
  const scenario = createWebShellDaemonScenario({
    supportedCommands: {
      availableCommands: [
        {
          name: 'compress',
          description: 'Compress context',
          input: null,
          _meta: { source: 'builtin-command' },
        },
      ],
    },
    state: {
      models: {
        currentModelId: 'qwen-test',
        availableModels: [
          {
            modelId: 'qwen-test',
            name: 'Qwen Test',
            contextLimit: 100_000,
          },
        ],
      },
    },
  });
  const daemon = await installMockDaemon(page, scenario, { baseURL });
  let used = initialUsed;
  const submitted: unknown[] = [];
  await page.route(/\/session\/[^/]+\/context-usage(?:\?|$)/, (route) =>
    route.fulfill({ json: reading(scenario, used) }),
  );
  await page.route(/\/session\/[^/]+\/prompt$/, (route) => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill({
      status: 202,
      json: { promptId: `compression-${submitted.length}`, lastEventId: 20 },
    });
  });
  const start = async () => {
    const connection = await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent(
      replayCompleteEvent({
        sessionId: connection.sessionId,
        replayedCount: 0,
      }),
    );
    await daemon.sendEvent({
      id: 19,
      v: 1,
      type: 'session_update',
      data: {
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: { usage: { inputTokens: initialUsed } },
        },
      },
    });
    await expect(page.getByText('Loading...')).toHaveCount(0);
  };
  return {
    scenario,
    daemon,
    submitted,
    start,
    setUsed: (next: number) => {
      used = next;
    },
    sendUsage: (inputTokens: number, id: number) =>
      daemon.sendEvent({
        id,
        v: 1,
        type: 'session_update',
        data: {
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '' },
            _meta: { usage: { inputTokens } },
          },
        },
      }),
  };
}

test('@smoke guides high usage, shows compression progress/comparison, and keeps failures retryable', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const session = await prepareContextCompression(
    page,
    String(testInfo.project.use.baseURL),
  );
  await page.goto(`/session/${session.scenario.sessionId}?theme=light`);
  await session.start();

  const ring = page.locator('[data-web-shell-context-usage]');
  const strip = page.locator('[data-web-shell-composer-compression]');
  const popover = page.locator('[data-web-shell-context-popover]');
  await expect(ring).toHaveAttribute('aria-label', '84.2% context used');
  await expect(strip).toHaveAttribute('data-state', 'high-watermark');
  await expect(strip).toContainText(
    'Context usage is 84.2%. Compress manually to keep responses responsive.',
  );
  await strip.getByRole('button', { name: 'Ignore', exact: true }).click();
  await expect(strip).toHaveCount(0);

  const editor = page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .first();
  await editor.fill('ordinary prompt');
  await editor.press('Enter');
  await expect.poll(() => session.submitted.length).toBe(1);
  expect(session.submitted[0]).toMatchObject({
    prompt: [{ type: 'text', text: 'ordinary prompt' }],
  });
  await expect(page.getByTestId('composer-status-stack')).toHaveCount(1);
  await expect(strip).toHaveCount(0);
  await session.daemon.sendEvent(
    turnCompleteEvent('compression-1', {
      id: 20,
      sessionId: session.scenario.sessionId,
    }),
  );
  await expect(ring).toHaveAttribute('aria-label', '84.2% context used');
  await expect(strip).toHaveCount(0);

  await session.sendUsage(91_000, 21);
  await expect(ring).toHaveAttribute('aria-label', '91.0% context used');
  await expect(strip).toHaveAttribute('data-state', 'high-watermark');
  await expect(strip).toContainText('91.0%');

  await strip
    .getByRole('button', { name: 'Compress now', exact: true })
    .click();
  await expect.poll(() => session.submitted.length).toBe(2);
  expect(session.submitted[1]).toMatchObject({
    prompt: [{ type: 'text', text: '/compress' }],
  });
  await page.keyboard.press('Escape');
  await expect(popover).not.toBeVisible();
  await expect(strip).toHaveAttribute('data-state', 'compressing');
  await expect(strip).toContainText('Compressing context…');
  await expect(
    strip.getByRole('button', { name: 'Cancel', exact: true }),
  ).toBeVisible();
  await expect(
    strip.getByRole('button', { name: 'View', exact: true }),
  ).toBeVisible();
  await expect(ring).toHaveAttribute('data-compressing', 'true');
  await expect(ring).toHaveAttribute('aria-busy', 'true');
  await expect(ring).toHaveAttribute('aria-label', 'Compressing context');

  session.setUsed(20_000);
  await session.daemon.sendEvent(
    turnCompleteEvent('compression-2', {
      id: 30,
      sessionId: session.scenario.sessionId,
    }),
  );
  await expect(ring).toHaveAttribute('aria-label', '20.0% context used');
  await expect(strip).toHaveAttribute('data-state', 'result');
  await expect(strip).toHaveAttribute('data-result', 'completed');
  await expect(strip).toContainText(
    'Context compressed: 91.0% → 20.0% (released 71.0k tokens)',
  );
  await strip.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(strip).toHaveCount(0);

  await ring.hover();
  await expect(popover).toBeVisible();
  await popover
    .getByRole('button', { name: 'Compress context', exact: true })
    .click();
  await expect.poll(() => session.submitted.length).toBe(3);
  await page.keyboard.press('Escape');
  await expect(popover).not.toBeVisible();
  await session.daemon.sendEvent({
    id: 40,
    v: 1,
    type: 'turn_error',
    data: {
      sessionId: session.scenario.sessionId,
      promptId: 'compression-3',
      message: 'Provider compression failed',
      code: 'internal_error',
    },
  });
  await expect(strip).toHaveAttribute('data-state', 'result');
  await expect(strip).toHaveAttribute('data-result', 'failed');
  await expect(strip).toHaveRole('alert');
  await expect(strip).toContainText('Context compression failed.');
  await expect(
    strip.getByRole('button', { name: 'Retry', exact: true }),
  ).toBeEnabled();
  await page.waitForTimeout(300);
  await expect(strip).toBeVisible();
  await strip.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(strip).toHaveCount(0);
});

test('@smoke routes typed /compress through the instrumented compression surface', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const session = await prepareContextCompression(
    page,
    String(testInfo.project.use.baseURL),
  );
  await page.goto(`/session/${session.scenario.sessionId}?theme=light`);
  await session.start();

  const ring = page.locator('[data-web-shell-context-usage]');
  const strip = page.locator('[data-web-shell-composer-compression]');
  await expect(ring).toHaveAttribute('aria-label', '84.2% context used');
  const editor = page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .first();
  await editor.fill('/compress');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect.poll(() => session.submitted.length).toBe(1);
  expect(session.submitted[0]).toMatchObject({
    prompt: [{ type: 'text', text: '/compress' }],
  });
  await expect(strip).toHaveAttribute('data-state', 'compressing');
  await expect(strip).toContainText('Compressing context…');
  await expect(ring).toHaveAttribute('data-compressing', 'true');
  await expect(ring).toHaveAttribute('aria-busy', 'true');

  session.setUsed(20_000);
  await session.daemon.sendEvent(
    turnCompleteEvent('compression-1', {
      id: 30,
      sessionId: session.scenario.sessionId,
    }),
  );
  await expect(ring).toHaveAttribute('aria-label', '20.0% context used');
  await expect(strip).toHaveAttribute('data-state', 'result');
  await expect(strip).toContainText(
    'Context compressed: 84.2% → 20.0% (released 64.2k tokens)',
  );
});

test('@smoke returns keyboard focus to the composer after strip actions', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const session = await prepareContextCompression(
    page,
    String(testInfo.project.use.baseURL),
  );
  await page.goto(`/session/${session.scenario.sessionId}?theme=light`);
  await session.start();

  const strip = page.locator('[data-web-shell-composer-compression]');
  const editor = page
    .locator('[data-web-shell-composer-editor] .cm-content')
    .first();
  await strip
    .getByRole('button', { name: 'Compress now', exact: true })
    .click();
  await expect.poll(() => session.submitted.length).toBe(1);
  await expect(strip).toHaveAttribute('data-state', 'compressing');
  await strip.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editor).toBeFocused();
});

test.describe('mobile simple composer compression', () => {
  const pixel7 = { ...devices['Pixel 7'] };
  delete (pixel7 as { defaultBrowserType?: string }).defaultBrowserType;
  test.use(pixel7);

  test('@smoke exposes the high-watermark ring in-place, reuses streaming status while compressing, and shows a compact result line', async ({
    page,
  }, testInfo) => {
    const session = await prepareContextCompression(
      page,
      String(testInfo.project.use.baseURL),
    );
    await page.goto(
      `/e2e/composer-layout-harness.html?composerVariant=simple&tags=false&theme=light&sessionId=${session.scenario.sessionId}`,
    );
    await session.start();

    await expect(
      page.locator('[data-web-shell-composer-variant="simple"]'),
    ).toBeVisible();
    const strip = page.locator('[data-web-shell-composer-compression]');
    // No separate high-watermark banner row on narrow viewports.
    await expect(strip).toHaveCount(0);

    const ring = page.locator('[data-web-shell-context-usage]');
    await expect(ring).toBeVisible();
    await expect(ring).toHaveAttribute('aria-label', '84.2% context used');
    const ringBox = await ring.boundingBox();
    expect(ringBox).not.toBeNull();
    expect(ringBox!.height).toBeGreaterThanOrEqual(43.5);
    expect(ringBox!.width).toBeGreaterThanOrEqual(43.5);

    await ring.click();
    const popover = page.locator('[data-web-shell-context-popover]');
    await expect(popover).toBeVisible();
    await popover
      .getByRole('button', { name: 'Compress context', exact: true })
      .click();
    await expect.poll(() => session.submitted.length).toBe(1);

    // Compressing state reuses the single-line StreamingStatus instead of
    // stacking a second banner row.
    await expect(strip).toHaveCount(0);
    await expect(ring).toHaveAttribute('data-compressing', 'true');
    const streamingStatus = page.locator(
      '[data-web-shell-streaming-status][data-compression-status="compressing"]',
    );
    await expect(streamingStatus).toBeVisible();
    await expect(streamingStatus).toContainText('Compressing…');
    await expect(
      streamingStatus.getByRole('button', { name: 'Cancel', exact: true }),
    ).toBeVisible();

    session.setUsed(20_000);
    await session.daemon.sendEvent(
      turnCompleteEvent('compression-1', {
        id: 30,
        sessionId: session.scenario.sessionId,
      }),
    );
    // Below 80% again, the simple composer hides the ring to reclaim width.
    await expect(ring).toHaveCount(0);
    await expect(strip).toHaveAttribute('data-state', 'result');
    await expect(strip).toHaveAttribute('data-compact', 'true');
    await expect(strip).toContainText('Compressed 84.2% → 20.0% (-64.2k)');
    const resultBox = await strip.boundingBox();
    expect(resultBox).not.toBeNull();
    expect(resultBox!.height).toBeLessThan(38);
    const truncated = await strip
      .locator('span')
      .first()
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1);
    expect(truncated).toBe(false);
  });
});
