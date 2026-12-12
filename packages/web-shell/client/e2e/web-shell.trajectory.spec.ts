/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, test, type Locator, type Page } from './utils/test';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type WebShellDaemonScenario,
} from './utils/mockDaemon';

/**
 * Turns in the served page. Five rows each — header, prompt, request, answer,
 * tool — is well past what fits, which is the point: the grid is virtualized,
 * so every assertion about scrolling needs rows that are not all mounted.
 */
const TURNS = 40;
const ROWS_PER_TURN = 5;
/**
 * Turns start a minute apart and each is busy for about a second, so the
 * overview's idle-time cut is what makes the spans wide enough to click.
 */
const SESSION_START = 1_760_000_000_000;
const turnStart = (turn: number) => SESSION_START + turn * 60_000;

function sessionUpdate(update: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: update,
  } as unknown as DaemonEvent;
}

function recordMeta(recordId: string): Record<string, unknown> {
  return {
    qwenTranscript: { sourceRecordIds: [recordId], segmentId: `${recordId}:0` },
    'qwen.session.recordId': recordId,
  };
}

/**
 * One page of transcript events in the shape paged replay produces: a prompt,
 * a request timing frame, an answer, and a tool call whose own frame carries
 * its duration.
 */
function transcriptEvents(turns: number, firstTurn = 1): DaemonEvent[] {
  const events: DaemonEvent[] = [];
  for (let turn = firstTurn; turn < firstTurn + turns; turn += 1) {
    const callId = `call_${String(turn).padStart(4, '0')}`;
    events.push(
      sessionUpdate({
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: `Prompt number ${turn}` },
        _meta: recordMeta(`rec-${turn}-user`),
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timing: {
            kind: 'request',
            durationMs: 1000 + turn,
            startedAt: turnStart(turn),
            ttftMs: 400 + turn,
            status: 'ok',
            model: 'qwen3.8-max',
            responseId: `chatcmpl-${turn}`,
          },
          'qwen.session.recordId': `rec-${turn}-timing`,
        },
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: `Answer number ${turn}` },
        _meta: recordMeta(`rec-${turn}-answer`),
      }),
      sessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: callId,
        status: 'in_progress',
        title: `ReadFile: note-${turn}.txt`,
        kind: 'read',
        rawInput: { file_path: `/workspace/demo/note-${turn}.txt` },
        _meta: { toolName: 'read_file', ...recordMeta(`rec-${turn}-call`) },
      }),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          timing: {
            kind: 'tool',
            durationMs: 20 + turn,
            // The request's end: the tool ran as soon as the model asked.
            startedAt: turnStart(turn) + 1000 + turn,
            callId,
            toolName: 'read_file',
            toolStatus: 'success',
          },
          'qwen.session.recordId': `rec-${turn}-tooltiming`,
        },
      }),
      sessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: callId,
        status: 'completed',
        _meta: { toolName: 'read_file', ...recordMeta(`rec-${turn}-result`) },
      }),
    );
  }
  return events;
}

/** Picks a facet in the toolbar's Filter popover, opening it when needed. */
async function chooseFilter(
  page: Page,
  group: 'Record type' | 'Execution status' | 'Slow calls',
  option: string,
) {
  const popover = page.locator('[role="dialog"][data-state="open"]');
  if (!(await popover.isVisible()))
    await page
      .locator('[data-trajectory-filters]')
      .getByRole('button', { name: /^Filter/ })
      .click();
  await popover
    .getByRole('radiogroup', { name: group })
    .getByRole('radio', { name: option, exact: true })
    .click();
}

async function expectFilter(
  page: Page,
  group: 'Record type' | 'Execution status' | 'Slow calls',
  option: string,
) {
  const popover = page.locator('[role="dialog"][data-state="open"]');
  if (!(await popover.isVisible()))
    await page
      .locator('[data-trajectory-filters]')
      .getByRole('button', { name: /^Filter/ })
      .click();
  await expect(
    popover
      .getByRole('radiogroup', { name: group })
      .getByRole('radio', { name: option, exact: true }),
  ).toBeChecked();
}

async function openTrajectory(
  page: Page,
  baseURL: string,
  options: {
    hasMore?: boolean;
    transcriptPage?: WebShellDaemonScenario['transcriptPage'];
  } = {},
): Promise<Locator> {
  const scenario = createWebShellDaemonScenario({
    workspaceCwd: '/tmp/qwen-web-shell-e2e',
    transcriptPage: options.transcriptPage ?? {
      events: transcriptEvents(TURNS),
      ...(options.hasMore ? { hasMore: true } : {}),
    },
  });
  await installMockDaemon(page, scenario, { baseURL });
  await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
  await expect(
    page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
  ).toBeVisible();

  await page
    .getByRole('button', { name: /Toggle right panel|切换右侧扩展区/ })
    .click();
  await page.getByTestId('right-panel-open-trajectory').click();
  const grid = page.getByTestId('trajectory-rows');
  await expect(grid).toBeVisible();
  return grid;
}

test('P3 links chat tools and replies to selected records and back', async ({
  page,
  baseURL,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const events = transcriptEvents(1);
  events.push(
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Final response' },
      _meta: recordMeta('final'),
    }),
  );
  const scenario = createWebShellDaemonScenario({
    events,
    transcriptPage: { events },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(`/session/${scenario.sessionId}`);
  const chat = page.locator('[data-web-shell-message-list]');
  const links = chat.getByRole('button', { name: 'Show in trajectory' });
  await chat.getByRole('button', { name: 'Expand steps' }).click();
  await expect(links).toHaveCount(2);
  await links.first().click();
  const grid = page.getByTestId('trajectory-rows');
  const selected = grid.locator('[aria-selected="true"]');
  await expect(selected).toContainText('note-1.txt');
  await selected.click();
  const detail = page.getByTestId('trajectory-detail');
  await detail.getByText('Raw JSON').click();
  await expect(detail.locator('[data-section="raw"] pre')).toContainText(
    'file_path',
  );
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(chat.locator('[class*="_flash_"]')).toContainText('note-1.txt');
  await links.last().click();
  await expect(selected).toContainText('Final response');
  await selected.click();
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(chat.locator('[class*="_flash_"]')).toContainText(
    'Final response',
  );
});

test('P3 does not guess by text or ordinal across history windows', async ({
  page,
  baseURL,
}) => {
  const answer = (id: string) =>
    sessionUpdate({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Same reply' },
      _meta: recordMeta(id),
    });
  const prompt = transcriptEvents(1)[0]!;
  const scenario = createWebShellDaemonScenario({
    events: [prompt, answer('chat')],
    transcriptPage: { events: [prompt, answer('trajectory')] },
  });
  await installMockDaemon(page, scenario, { baseURL: baseURL! });
  await page.goto(`/session/${scenario.sessionId}`);
  await page.getByRole('button', { name: 'Show in trajectory' }).click();
  const panel = page.getByTestId('trajectory-panel');
  await expect(panel.getByText(/No unique match/)).toBeVisible();
  await expect(panel.locator('[aria-selected="true"]')).toHaveCount(0);
  await panel.getByText('Same reply').click();
  const detail = page.getByTestId('trajectory-detail');
  await detail.getByRole('button', { name: 'Show in chat' }).click();
  await expect(detail.getByText(/No unique match/)).toBeVisible();
});

function overviewSpans(page: Page): Locator {
  return page.locator(
    '[data-testid="trajectory-overview"] [data-testid="trajectory-span"]',
  );
}

async function activeRowOf(page: Page, grid: Locator): Promise<Locator> {
  await expect(grid).toHaveAttribute('aria-activedescendant', /.+/);
  const active = await grid.getAttribute('aria-activedescendant');
  // Matched as an attribute, not as `#id`: React's `useId` puts colons in
  // the value, which a CSS id selector cannot carry.
  return page.locator(`[id="${active}"]`);
}

/** The right panel's edge; the details split has a handle of its own. */
const RIGHT_PANEL_HANDLE =
  '[role="separator"][aria-orientation="vertical"]:not([aria-label="Resize details"])';

async function resizePanel(page: Page, width: number) {
  const panel = page.getByTestId('trajectory-panel');
  const current = (await panel.boundingBox())!.width;
  const handle = (await page.locator(RIGHT_PANEL_HANDLE).last().boundingBox())!;
  await page.mouse.move(
    handle.x + handle.width / 2,
    handle.y + handle.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    handle.x + handle.width / 2 + current - width,
    handle.y + handle.height / 2,
    { steps: 5 },
  );
  await page.mouse.up();
  await expect
    .poll(async () => Math.round((await panel.boundingBox())!.width))
    .toBe(width);
}

/** Rows the virtualizer has mounted, which is never the whole page. */
function mountedRows(page: Page): Locator {
  return page.locator('[data-testid="trajectory-rows"] [role="row"]');
}

test.describe('trajectory panel', () => {
  test('P4 shows recorded trends and reveals insight rows', async ({
    page,
    baseURL,
  }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const usage = (inputTokens: number) =>
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: { usage: { inputTokens, outputTokens: 13 } },
      });
    const events = [
      ...transcriptEvents(1),
      usage(1000),
      ...transcriptEvents(1, 2),
      usage(2500),
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Compressed history' },
        _meta: {
          ...recordMeta('compressed'),
          contextCompression: {
            phase: 'done',
            originalTokenCount: 2600,
            newTokenCount: 800,
            newTokenCountIsEstimated: true,
          },
        },
      }),
      ...transcriptEvents(20, 3),
      usage(2500),
    ];
    const grid = await openTrajectory(page, baseURL!, {
      transcriptPage: { events },
    });
    await resizePanel(page, 320);
    const panel = page.getByTestId('trajectory-panel');
    const button = (name: string) =>
      panel.getByRole('button', { name, exact: true });
    await button('Tokens').click();
    await expect(button('2513 #2')).toBeVisible();
    await expect(panel.getByLabel('Not recorded').first()).toBeVisible();
    const last = button('2513 #22');
    await expect(last).not.toBeInViewport();
    await last.click();
    await expect(last).toHaveAttribute('aria-current', 'true');
    for (const [view, point] of [
      ['Tokens', '2513 #22'],
      ['Context', '2500 #22'],
    ] as const) {
      await button('Duration').click();
      await button(view).click();
      await expect(button(point)).toHaveAttribute('aria-current', 'true');
      await expect(button(point)).toBeInViewport({ ratio: 0.95 });
    }
    await button('Context').click();
    await expect(button('2500 #2')).toBeVisible();
    await button('2600 → ~800 ↓ Compression').click();
    await expect(await activeRowOf(page, grid)).toContainText(
      'Compressed history',
    );
    const toggle = panel.getByRole('button', { name: /Insights \(1\)/ });
    await toggle.click();
    await panel
      .getByRole('button', { name: /Input tokens ≥ 2×.*1000 → 2500/ })
      .click();
    const active = await activeRowOf(page, grid);
    await expect(active.getByTestId('trajectory-row-request')).toHaveAttribute(
      'data-row-key',
      'req:rec-2-timing',
    );
    await panel.screenshot({
      path: resolve(process.cwd(), '../../.qwen/e2e-tests/trajectory-p4.png'),
    });
    await toggle.click();
    await button('Duration').click();
    await expect(page.getByTestId('trajectory-overview')).toBeVisible();
  });

  test('preserves a paused execution anchor through live updates and collapse @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const scenario = createWebShellDaemonScenario({
      transcriptPage: { events: transcriptEvents(TURNS) },
    });
    const execution = (index: number): DaemonEvent => ({
      v: 1,
      id: index + 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'agent_message_chunk',
        _meta: {
          executionLifecycle: {
            v: 1,
            kind: 'request',
            phase: 'started',
            executionId: `request-${index}`,
            sessionId: scenario.sessionId,
            promptId: 'p',
            model: `model-${index}`,
            startedAt: SESSION_START + index,
          },
        },
      },
    });
    scenario.events = Array.from({ length: 40 }, (_, index) =>
      execution(index),
    );
    const daemon = await installMockDaemon(page, scenario, {
      baseURL: String(testInfo.project.use.baseURL),
    });
    await page.route(`**/session/${scenario.sessionId}/load`, (route) =>
      route.fulfill({
        json: {
          sessionId: scenario.sessionId,
          workspaceCwd: scenario.workspaceCwd,
          clientId: scenario.clientId,
          attached: true,
          createdAt: Date.now(),
          hasActivePrompt: false,
          state: scenario.state,
          compactedReplay: scenario.events,
          liveJournal: [],
          lastEventId: 40,
          eventEpoch: 'trajectory-follow-test',
        },
      }),
    );
    await page.goto(`/session/${encodeURIComponent(scenario.sessionId)}`);
    await daemon.sse.waitForConnection(scenario.sessionId);
    await daemon.sendEvent({ v: 1, type: 'replay_complete', data: {} });
    await page
      .getByRole('button', { name: /Toggle right panel|切换右侧扩展区/ })
      .click();
    await page.getByTestId('right-panel-open-trajectory').click();
    const section = page.getByTestId('trajectory-executions');
    const grid = section.getByRole('grid');
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    await expect(grid).toHaveAttribute('aria-rowcount', '40');
    expect(await grid.getByRole('row').count()).toBeLessThan(40);
    await grid.focus();
    await grid.press('End');
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Paused',
    );
    await expect(grid.locator('[data-active="true"]')).toBeInViewport();
    await expect(grid).toHaveAttribute('aria-activedescendant', /.+/);
    await page.getByTestId('trajectory-follow-status').click();
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    const historyReads = () =>
      daemon.requests.filter((request) => /\/transcript$/.test(request.path))
        .length;
    const beforeReads = historyReads();
    const anchor = () =>
      grid.evaluate((element) => {
        const top = element.getBoundingClientRect().top;
        const row = Array.from(
          element.querySelectorAll<HTMLElement>('[role="row"]'),
        ).find((row) => row.getBoundingClientRect().bottom > top);
        return {
          key: row?.dataset.executionKey,
          offset: row
            ? Math.round(row.getBoundingClientRect().top - top)
            : undefined,
        };
      });
    await grid.evaluate((element) => {
      element.scrollTop = 347;
    });
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Paused',
    );
    const held = await anchor();
    expect(held.key).toBeTruthy();
    await daemon.sendEvent(execution(40));
    await expect(grid).toHaveAttribute('aria-rowcount', '41');
    await expect.poll(anchor).toEqual(held);
    await expect(
      page
        .getByTestId('trajectory-jump-latest')
        .getByRole('img', { name: 'New executions arrived' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect.poll(anchor).toEqual(held);
    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect.poll(anchor).toEqual(held);
    await section.getByRole('button', { name: /Recent executions/ }).click();
    await daemon.sendEvent(execution(41));
    await expect(
      section.getByRole('button', { name: /Recent executions/ }),
    ).toContainText('(42)');
    await expect(grid).toHaveCount(0);
    await section.getByRole('button', { name: /Recent executions/ }).click();
    await expect.poll(anchor).toEqual(held);
    expect(historyReads()).toBe(beforeReads);
    const button = page.getByTestId('trajectory-follow-status');
    await button.click();
    await expect(page.getByTestId('trajectory-follow-status')).toHaveText(
      'Live',
    );
    await expect
      .poll(() => grid.evaluate((element) => element.scrollTop))
      .toBe(0);
    await expect(button).toBeFocused();
    expect(historyReads()).toBe(beforeReads + 1);
  });

  test('keeps inspector content and copy reachable in a short window @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 600 });
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    const panel = page.getByTestId('trajectory-panel');
    await panel.getByTestId('trajectory-row-tool').last().click();
    const detail = panel.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'drill-in');
    const input = detail.locator('[data-section="input"]');
    const content = input.locator('pre');
    const copy = input.getByRole('button', { name: 'Copy Input' });
    const box = (await panel.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 20);
    await page.mouse.wheel(0, 600);
    await expect(content).toBeInViewport();
    await expect(copy).toBeInViewport();
    await expect(content).toContainText('/workspace/demo/note-40.txt');
    await copy.click();
    await expect(copy).toBeFocused();
    await expect(detail.getByRole('status')).toHaveText('Copied');
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toBe(await content.textContent());
    expect(JSON.parse(copied)).toEqual({
      file_path: `/workspace/demo/note-${TURNS}.txt`,
    });
  });

  test('inspects a selected tool without fetching more transcript data @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const failedLegend = page.getByText('Failed', { exact: true });
    const legendBox = (await failedLegend.boundingBox())!;
    const iconBox = (await failedLegend.locator('svg').boundingBox())!;
    expect(
      Math.abs(
        iconBox.y + iconBox.height / 2 - (legendBox.y + legendBox.height / 2),
      ),
    ).toBeLessThanOrEqual(1);
    let detailRequests = 0;
    page.on('request', (request) => {
      if (/\/transcript(?:\?|$)|\/attachments?\//.test(request.url())) {
        detailRequests += 1;
      }
    });
    const tool = page.getByTestId('trajectory-row-tool').last();
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toBeVisible();
    await expect(tool).toBeInViewport();
    await expect(inspector.locator('[data-section="input"]')).toContainText(
      `/workspace/demo/note-${TURNS}.txt`,
    );
    await expect(inspector.locator('[data-section="output"]')).toContainText(
      'Not recorded',
    );
    const evidenceDir = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr2',
    );
    mkdirSync(evidenceDir, { recursive: true });
    const panel = page.getByTestId('trajectory-panel');
    const resizeHandle = page.locator(RIGHT_PANEL_HANDLE).last();
    for (const width of [320, 960]) {
      const current = (await panel.boundingBox())!.width;
      const handle = (await resizeHandle.boundingBox())!;
      await page.mouse.move(
        handle.x + handle.width / 2,
        handle.y + handle.height / 2,
      );
      await page.mouse.down();
      await page.mouse.move(
        handle.x + handle.width / 2 + current - width,
        handle.y + handle.height / 2,
        { steps: 5 },
      );
      await page.mouse.up();
      await expect
        .poll(async () => Math.round((await panel.boundingBox())!.width))
        .toBe(width);
      await expect(tool).toBeInViewport();
      const rowBox = (await tool.boundingBox())!;
      const metricsBox = (await tool
        .getByTestId('trajectory-row-metrics')
        .boundingBox())!;
      expect(metricsBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
      expect(metricsBox.y + metricsBox.height).toBeLessThanOrEqual(
        rowBox.y + rowBox.height + 1,
      );
      expect(metricsBox.x + metricsBox.width).toBeLessThanOrEqual(
        rowBox.x + rowBox.width + 1,
      );
      expect(
        await panel.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        ),
      ).toBeLessThanOrEqual(1);
      await panel.screenshot({
        path: resolve(evidenceDir, `inspector-${width}.png`),
      });
      const ids = inspector.locator('[data-section="ids"]');
      if (!(await ids.evaluate((node) => (node as HTMLDetailsElement).open)))
        await ids.locator('summary').click();
      await expect(ids.getByText('call_0040')).toBeVisible();
      await panel.screenshot({
        path: resolve(evidenceDir, `inspector-summary-${width}.png`),
      });
    }
    // 960 px is wide enough for details to sit beside the list.
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    await inspector.getByRole('button', { name: 'Close details' }).click();
    await expect(inspector).toHaveCount(0);
    await expect(grid).toBeFocused();
    expect(detailRequests).toBe(0);
  });

  test('drills into details when docked and returns to the same place @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const panel = page.getByTestId('trajectory-panel');
    await grid.evaluate((element) => {
      element.scrollTop = element.scrollHeight / 2;
    });
    const target = page
      .getByTestId('trajectory-row-tool')
      .filter({ hasText: 'note-20.txt' });
    await target.click();
    await expect(target).toHaveAttribute('data-selected', 'true');
    const selectedId = await target.evaluate(
      (element) => element.closest('[role="row"]')!.id,
    );
    const offset = await grid.evaluate((element) => element.scrollTop);

    const detail = panel.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'drill-in');
    await expect(detail.locator('h3')).toBeFocused();
    // The summary bar and the strip stay; the toolbar and list are covered.
    await expect(panel.getByTestId('trajectory-metrics')).toBeInViewport();
    await expect(panel.getByTestId('trajectory-overview')).toBeInViewport();
    const covered = (await detail.boundingBox())!;
    expect(covered.y).toBeLessThanOrEqual(
      (await panel
        .getByRole('searchbox', { name: 'Search loaded records' })
        .boundingBox())!.y,
    );
    // Room for at least 20 lines of 17 px content.
    expect(covered.height - 40).toBeGreaterThanOrEqual(20 * 17);

    await page.keyboard.press('Escape');
    await expect(detail).toHaveCount(0);
    await expect(grid).toBeFocused();
    expect(
      Math.abs((await grid.evaluate((element) => element.scrollTop)) - offset),
    ).toBeLessThanOrEqual(34);
    await expect(grid).toHaveAttribute('aria-activedescendant', selectedId);
  });

  test('resizes side details with the pointer and the keyboard @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    await resizePanel(page, 1200);
    await page.getByTestId('trajectory-row-tool').last().click();
    const detail = page.getByTestId('trajectory-detail');
    await expect(detail).toHaveAttribute('data-presentation', 'side');
    const width = async () => Math.round((await detail.boundingBox())!.width);
    // Starts at 40% of the panel.
    expect(Math.abs((await width()) - 480)).toBeLessThanOrEqual(8);

    const handle = page.getByRole('separator', { name: 'Resize details' });
    const drag = async (dx: number) => {
      const grip = (await handle.boundingBox())!;
      const y = grip.y + grip.height / 2;
      await page.mouse.move(grip.x + grip.width / 2, y);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2 + dx, y, { steps: 5 });
      await page.mouse.up();
    };
    await drag(-100);
    await expect.poll(width).toBeGreaterThan(560);

    const dragged = await width();
    await handle.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(width).toBeLessThan(dragged);

    // Never narrower than 320 px, never wider than 60% of the panel.
    await drag(600);
    await expect.poll(width).toBeLessThanOrEqual(330);
    expect(await width()).toBeGreaterThanOrEqual(319);
    // In two steps, so the pointer stays inside the trajectory panel.
    await drag(-250);
    await drag(-250);
    await expect.poll(width).toBeLessThanOrEqual(721);
    expect(await width()).toBeGreaterThanOrEqual(700);
  });

  for (const { language, theme } of [
    { language: 'en', theme: 'dark' },
    { language: 'zh-CN', theme: 'light' },
  ]) {
    test(`fits 320, 480 and 960px panel widths in ${language} ${theme}`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 2400, height: 900 });
      await page.addInitScript(
        ({ language, theme }) => {
          localStorage.setItem('qwen-code-web-shell-language', language);
          localStorage.setItem('qwen-code-web-shell-theme', theme);
        },
        { language, theme },
      );
      await openTrajectory(page, String(testInfo.project.use.baseURL));
      const panel = page.getByTestId('trajectory-panel');
      const resizeHandle = page
        .locator('[role="separator"][aria-orientation="vertical"]')
        .last();
      const output = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/trajectory-pr1',
      );
      mkdirSync(output, { recursive: true });
      const checkTiming = async (waterfall: boolean) => {
        const request = panel.getByTestId('trajectory-row-request').last();
        const metrics = request.getByTestId('trajectory-row-metrics');
        await expect(metrics).toContainText(
          /1\.0s · (First token|首 token) 440ms/,
        );
        expect(
          await metrics.evaluate((el) =>
            parseFloat(getComputedStyle(el).fontSize),
          ),
        ).toBeGreaterThanOrEqual(11);
        expect(
          await metrics.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        expect(
          await request.evaluate((el) => el.scrollWidth - el.clientWidth),
        ).toBeLessThanOrEqual(1);
        await expect(
          request.getByTestId('trajectory-waterfall-cell'),
        ).toBeVisible({ visible: waterfall });
      };
      for (const width of [320, 480, 960]) {
        const current = (await panel.boundingBox())!.width;
        const handle = (await resizeHandle.boundingBox())!;
        const x = handle.x + handle.width / 2;
        const y = handle.y + handle.height / 2;
        await page.mouse.move(x, y);
        await page.mouse.down();
        await page.mouse.move(x + current - width, y, { steps: 5 });
        await page.mouse.up();
        await expect
          .poll(async () => Math.round((await panel.boundingBox())!.width))
          .toBe(width);
        await expect(panel.getByTestId('trajectory-totals')).toBeInViewport();
        await expect(panel.getByTestId('trajectory-mode-active')).toBeVisible();
        await expect(panel.getByTestId('trajectory-mode-clock')).toBeVisible();
        const request = panel.getByTestId('trajectory-row-request').last();
        await request.scrollIntoViewIfNeeded();
        const rowBox = (await request.boundingBox())!;
        const labelBox = (await request.locator('span').nth(1).boundingBox())!;
        const metricsBox = (await request
          .getByTestId('trajectory-row-metrics')
          .boundingBox())!;
        await checkTiming(width === 960);
        expect(labelBox.width).toBeGreaterThanOrEqual(95);
        expect(metricsBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
        expect(metricsBox.y + metricsBox.height).toBeLessThanOrEqual(
          rowBox.y + rowBox.height + 1,
        );
        expect(metricsBox.x + metricsBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width + 1,
        );
        const overflow = await panel.evaluate(
          (element) => element.scrollWidth - element.clientWidth,
        );
        expect(overflow).toBeLessThanOrEqual(1);
        await panel.screenshot({
          path: resolve(output, `${language}-${theme}-${width}.png`),
        });
        if (width === 320) {
          for (const action of ['in', 'out', 'reset']) {
            const zoom = panel.getByTestId(`trajectory-zoom-${action}`);
            const box = (await zoom.boundingBox())!;
            expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(24);
          }
          const gridY = (await panel
            .getByTestId('trajectory-rows')
            .boundingBox())!.y;
          await panel.getByTestId('trajectory-about').click();
          await expect(page.getByRole('dialog')).toBeVisible();
          expect(
            (await panel.getByTestId('trajectory-rows').boundingBox())!.y,
          ).toBe(gridY);
          await page.screenshot({
            path: resolve(output, `${language}-${theme}-metric-help.png`),
          });
          await page.keyboard.press('Escape');
        }
      }
      if (language === 'zh-CN') {
        await panel.getByTestId('trajectory-row-tool').last().click();
        const inspector = panel.getByTestId('trajectory-detail');
        await expect(inspector).toBeVisible();
        await checkTiming(false);
        const evidenceDir = resolve(
          process.cwd(),
          '../../.qwen/e2e-tests/trajectory-pr2',
        );
        mkdirSync(evidenceDir, { recursive: true });
        await panel.screenshot({
          path: resolve(evidenceDir, 'inspector-zh-light-960.png'),
        });
        await inspector
          .getByRole('button', { name: /^(关闭详情|返回记录列表)$/ })
          .click();
      }
      const metricsBefore = await panel
        .getByTestId('trajectory-metrics')
        .innerText();
      await panel.getByTestId('trajectory-mode-clock').focus();
      await page.keyboard.press('Enter');
      await expect(panel.getByTestId('trajectory-mode-clock')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(await panel.getByTestId('trajectory-metrics').innerText()).toBe(
        metricsBefore,
      );
      await panel.getByTestId('trajectory-zoom-in').click();
      expect(await panel.getByTestId('trajectory-metrics').innerText()).toBe(
        metricsBefore,
      );
    });
  }

  test('explains timed rows with no start and a failed refresh over retained data', async ({
    page,
  }, testInfo) => {
    const events = transcriptEvents(1).map((event) => {
      const update = event.data as Record<string, unknown>;
      const meta = update['_meta'] as Record<string, unknown> | undefined;
      const timing = meta?.['timing'] as Record<string, unknown> | undefined;
      if (timing) delete timing['startedAt'];
      return event;
    });
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events },
    });
    const panel = page.getByTestId('trajectory-panel');
    await expect(panel.getByTestId('trajectory-overview')).toContainText(
      'Recorded durations have no start time',
    );
    await panel.getByTestId('trajectory-about').click();
    await expect(page.getByRole('dialog')).toContainText('without start');
    await page.keyboard.press('Escape');
    const output = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr1',
    );
    mkdirSync(output, { recursive: true });
    await panel.screenshot({ path: resolve(output, 'all-starts-missing.png') });
    const gridY = (await panel.getByTestId('trajectory-rows').boundingBox())!.y;

    await page.route('**/session/*/transcript*', async (route) => {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: '{"error":"refresh unavailable"}',
      });
    });
    await panel.getByRole('button', { name: 'Refresh' }).click();
    await panel.getByTestId('trajectory-warnings').click();
    await expect(
      page.locator('[role="dialog"][data-state="open"]'),
    ).toContainText('Refresh failed; showing the last successful read');
    await expect(panel.getByTestId('trajectory-rows')).toBeVisible();
    expect((await panel.getByTestId('trajectory-rows').boundingBox())!.y).toBe(
      gridY,
    );
    await panel.screenshot({
      path: resolve(output, 'refresh-failed-retained.png'),
    });
  });

  test('shows what each request and tool cost @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );

    await expect(grid).toHaveAttribute(
      'aria-rowcount',
      String(TURNS * ROWS_PER_TURN),
    );
    // The tail is where the panel opens: the newest turn is the one the reader
    // just watched run. Asserted on the real row rather than on a scroll
    // offset, because a stale offset leaves rows mounted below the viewport.
    const lastRow = mountedRows(page).last();
    await expect(lastRow).toHaveAttribute(
      'aria-rowindex',
      String(TURNS * ROWS_PER_TURN),
    );
    await expect(lastRow).toBeInViewport();

    const lastRequest = page
      .locator('[data-testid="trajectory-row-request"]')
      .last();
    await expect(lastRequest).toContainText('qwen3.8-max');
    await expect(lastRequest).toContainText(
      `${((1000 + TURNS) / 1000).toFixed(1)}s`,
    );
    const tool = page.getByTestId('trajectory-row-tool').last();
    await expect(tool.getByTitle('read_file')).toHaveText(
      `ReadFile: note-${TURNS}.txt`,
    );
    await expect(tool).not.toContainText('read_file');
    await expect(tool.getByTestId('trajectory-row-metrics')).toHaveText('60ms');
  });

  test('keeps its rows through the fullscreen toggle @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const before = await mountedRows(page).count();
    expect(before).toBeGreaterThan(0);

    // Hiding the dock resets its scroll offset without a scroll event. The
    // virtualizer goes on rendering rows for the offset it last saw, so every
    // one of them lands below the viewport and the reader is left with a blank
    // table under a header still reporting the run's totals.
    await page.getByRole('button', { name: 'Fullscreen' }).click();
    await expect(mountedRows(page).first()).toBeVisible();
    expect(await mountedRows(page).count()).toBeGreaterThan(0);
    const output = resolve(
      process.cwd(),
      '../../.qwen/e2e-tests/trajectory-pr1',
    );
    mkdirSync(output, { recursive: true });
    await page.getByTestId('trajectory-panel').screenshot({
      path: resolve(output, 'fullscreen.png'),
    });

    await page.getByRole('button', { name: 'Exit fullscreen' }).click();
    await expect(mountedRows(page).first()).toBeVisible();
    expect(await mountedRows(page).count()).toBeGreaterThan(0);
    await expect(grid).toBeVisible();
  });

  test('walks the rows from the keyboard @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    await grid.focus();

    await page.keyboard.press('ArrowDown');
    const first = grid.locator('[role="row"][aria-rowindex="1"]');
    await expect(first.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await first.getAttribute('id'))!,
    );
    await page.keyboard.press('ArrowDown');
    const second = grid.locator('[role="row"][aria-rowindex="2"]');
    await expect(second.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await second.getAttribute('id'))!,
    );

    // The last row has to be reachable and on screen, not merely mounted:
    // a stale scroll offset leaves rows in the DOM below the viewport.
    await page.keyboard.press('End');
    const activeRow = grid.locator(
      `[role="row"][aria-rowindex="${TURNS * ROWS_PER_TURN}"]`,
    );
    await expect(activeRow.getByRole('gridcell')).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await expect(grid).toHaveAttribute(
      'aria-activedescendant',
      (await activeRow.getAttribute('id'))!,
    );
    await expect(activeRow).toBeVisible();
    const [rowBox, gridBox] = await Promise.all([
      activeRow.boundingBox(),
      grid.boundingBox(),
    ]);
    expect(rowBox).not.toBeNull();
    expect(gridBox).not.toBeNull();
    expect(rowBox!.y).toBeGreaterThanOrEqual(gridBox!.y - 1);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(
      gridBox!.y + gridBox!.height + 1,
    );
  });

  test('comes back with its rows after a reload @smoke', async ({
    page,
  }, testInfo) => {
    const baseURL = String(testInfo.project.use.baseURL);
    await openTrajectory(page, baseURL);

    await page.reload();
    await expect(
      page.locator('[data-web-shell-root]:not([data-web-shell-gate])'),
    ).toBeVisible();

    // The loader is a function and cannot be stored, so a restored tab is
    // inert until the host rewires it — which is what this asserts.
    await expect(page.getByTestId('trajectory-rows')).toBeVisible();
    await expect(mountedRows(page).first()).toBeVisible();
  });

  test('blocks historical navigation when the older cursor is missing @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      hasMore: true,
    });

    await expect(page.getByTestId('trajectory-older-failed')).toContainText(
      'the page cursor did not advance',
    );
    // The same cursor cannot advance, so neither loading earlier records nor
    // a retry is offered.
    await expect(page.getByTestId('trajectory-window-older')).toHaveCount(0);
    await expect(page.getByTestId('trajectory-older-retry')).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  test('draws one span per timed record @smoke', async ({ page }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL));

    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    await expect(
      page.locator('[data-testid="trajectory-span"][data-lane="0"]'),
    ).toHaveCount(TURNS);
    await expect(
      page.locator('[data-testid="trajectory-span"][data-lane="1"]'),
    ).toHaveCount(TURNS);
  });

  test('filters slow calls and reveals both rankings in record order', async ({
    page,
  }, testInfo) => {
    const events = transcriptEvents(3);
    events.splice(
      3,
      0,
      sessionUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '' },
        _meta: {
          usage: { inputTokens: 123, outputTokens: 7, cachedReadTokens: 90 },
        },
      }),
    );
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
      {
        transcriptPage: { events },
      },
    );
    const metrics = page.getByTestId('trajectory-metrics');
    const before = await metrics.innerText();
    await expectFilter(page, 'Slow calls', 'No threshold');
    await chooseFilter(page, 'Slow calls', '≥ 5 s');
    await expectFilter(page, 'Slow calls', '≥ 5 s');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('trajectory-row-request')).toHaveCount(0);
    expect(await metrics.innerText()).toBe(before);
    await metrics.click();
    const stats = page.getByTestId('trajectory-statistics');
    await expect(stats).toContainText('123 / 7 / 90');
    await stats.getByRole('button').first().click();
    await expect(await activeRowOf(page, grid)).toContainText('#3');
    await expect(stats).toBeHidden();
    await metrics.click();
    await stats.getByRole('button', { name: /130$/ }).click();
    await expect(await activeRowOf(page, grid)).toContainText('#1');
    await expect(grid.getByTestId('trajectory-row-tool')).toHaveText([
      /note-1/,
      /note-2/,
      /note-3/,
    ]);
  });

  test('clicking a span selects and reveals its row @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    // Opened at the tail, so turn 3 is far above the viewport and unmounted.
    await expect(grid.getByText('note-3.txt')).toHaveCount(0);

    // Spans run in time order, request then tool, one pair per turn.
    await overviewSpans(page)
      .nth(2 * (3 - 1) + 1)
      .click();

    const row = await activeRowOf(page, grid);
    await expect(row).toContainText('note-3.txt');
    const [rowBox, gridBox] = await Promise.all([
      row.boundingBox(),
      grid.boundingBox(),
    ]);
    expect(rowBox).not.toBeNull();
    expect(gridBox).not.toBeNull();
    expect(rowBox!.y).toBeGreaterThanOrEqual(gridBox!.y - 1);
    expect(rowBox!.y + rowBox!.height).toBeLessThanOrEqual(
      gridBox!.y + gridBox!.height + 1,
    );
  });

  test('lights the span of the row the keyboard selected @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    // A click on a row would open its details; only focus is wanted here.
    await grid.focus();

    // The last row is the last turn's tool call, which is the last span.
    await page.keyboard.press('End');

    const current = page.locator(
      '[data-testid="trajectory-span"][data-current]',
    );
    await expect(current).toHaveCount(1);
    await expect(current).toHaveAttribute('data-lane', '1');
    await expect(overviewSpans(page).last()).toHaveAttribute(
      'data-current',
      'true',
    );
  });

  test('holds the table still while the overview reloads @smoke', async ({
    page,
  }, testInfo) => {
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
    );
    const overview = page.getByTestId('trajectory-overview');
    const refresh = page
      .getByTestId('trajectory-panel')
      .getByRole('button', { name: 'Refresh' });
    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    const before = await Promise.all([
      overview.boundingBox(),
      grid.boundingBox(),
    ]);

    await refresh.click();
    await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
    await expect(refresh).toBeEnabled();

    const after = await Promise.all([
      overview.boundingBox(),
      grid.boundingBox(),
    ]);
    // The overview is a flex sibling of the scrolled rows: if its height moved
    // at all, so would every row under the reader.
    expect(before[0]!.height).toBe(128);
    expect(after[0]!.height).toBe(128);
    expect(after[1]!.y).toBe(before[1]!.y);
  });

  test.describe('time selection', () => {
    /** Centre of a span, where a press lands on it rather than beside it. */
    async function centreOf(span: Locator) {
      const box = await span.boundingBox();
      expect(box).not.toBeNull();
      return { x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 };
    }

    /** A real press, travel and release, as a hand makes it. */
    async function dragBetween(
      page: Page,
      from: { x: number; y: number },
      to: { x: number; y: number },
    ) {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
    }

    /**
     * Drag from the middle of turn 11's request to the middle of turn 15's.
     * Idle time is cut, so the stretch covers all of turns 12–14, turn 11's
     * request and the tool after it, and turn 15's request but not its tool.
     * Each kept turn keeps its header and prompt, and no answer ran in time:
     * 5 headers + 5 prompts + 5 requests + 4 tools.
     */
    const NARROWED_ROWS = 19;
    const requestSpan = (page: Page, turn: number) =>
      overviewSpans(page).nth(2 * (turn - 1));

    async function narrow(page: Page) {
      await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
      await dragBetween(
        page,
        await centreOf(requestSpan(page, 11)),
        await centreOf(requestSpan(page, 15)),
      );
    }

    test('narrows the table to the dragged time @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const from = await centreOf(requestSpan(page, 11));
      const to = await centreOf(requestSpan(page, 15));

      await narrow(page);

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await expect(page.getByTestId('trajectory-range-status')).toHaveText(
        `Visible records ${NARROWED_ROWS - 5} / window records ${TURNS * (ROWS_PER_TURN - 1)} (including context)`,
      );
      // The band spans what the hand travelled, to within a pixel either end.
      const band = await page.getByTestId('trajectory-range').boundingBox();
      expect(band).not.toBeNull();
      expect(Math.abs(band!.x - from.x)).toBeLessThanOrEqual(1.5);
      expect(Math.abs(band!.x + band!.width - to.x)).toBeLessThanOrEqual(1.5);
      await expect(
        overviewSpans(page).and(page.locator('[data-dimmed]')),
      ).toHaveCount(2 * TURNS - 9);
    });

    test('a click without a drag selects the span and leaves the table whole @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const point = await centreOf(requestSpan(page, 3));
      await page.mouse.click(point.x, point.y);

      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(TURNS * ROWS_PER_TURN),
      );
      const row = await activeRowOf(page, grid);
      await expect(row).toContainText('qwen3.8-max');
    });

    test('Escape and the clear button bring every row back @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const all = String(TURNS * ROWS_PER_TURN);

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await grid.focus();
      await page.keyboard.press('Escape');
      await expect(grid).toHaveAttribute('aria-rowcount', all);
      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      await page.getByTestId('trajectory-range-clear').click();
      await expect(grid).toHaveAttribute('aria-rowcount', all);
      await expect(page.getByTestId('trajectory-range-clear')).toHaveCount(0);
    });

    test('a right click on the overview clears the selection @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );

      const point = await centreOf(requestSpan(page, 30));
      await page.mouse.click(point.x, point.y, { button: 'right' });

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(TURNS * ROWS_PER_TURN),
      );
      await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
    });

    test('holds the table where it is while it narrows and widens @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
      );
      const before = await grid.boundingBox();

      await narrow(page);
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(NARROWED_ROWS),
      );
      const narrowed = await grid.boundingBox();
      await page.getByTestId('trajectory-range-clear').click();
      await expect(page.getByTestId('trajectory-range-clear')).toHaveCount(0);
      const after = await grid.boundingBox();

      // The header grows a button and says something else, and neither may
      // move the rows: the header and the overview are fixed-height siblings
      // of the scrolled box.
      expect(narrowed!.y).toBe(before!.y);
      expect(after!.y).toBe(before!.y);
    });

    test.describe('zoom and pan', () => {
      const plotBox = async (page: Page) => {
        const box = await page.getByTestId('trajectory-plot').boundingBox();
        expect(box).not.toBeNull();
        return box!;
      };

      /** The axis value names the track's right end, so it must end there. */
      async function expectValueAtTrackEnd(page: Page) {
        const [value, plot] = await Promise.all([
          page.getByTestId('trajectory-overview-busy').boundingBox(),
          page.getByTestId('trajectory-plot').boundingBox(),
        ]);
        expect(
          Math.abs(value!.x + value!.width - (plot!.x + plot!.width)),
        ).toBeLessThanOrEqual(1);
      }

      /** Wait until the drawn layer says it is zoomed, or not. */
      async function expectZoomed(page: Page, zoomed: boolean) {
        const domain = page.getByTestId('trajectory-domain');
        if (zoomed) await expect(domain).toHaveAttribute('data-zoomed', 'true');
        else await expect(domain).not.toHaveAttribute('data-zoomed');
      }

      test('zooms in around the pointer @smoke', async ({ page }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const target = requestSpan(page, 20);
        const before = await target.boundingBox();
        const gridBefore = await grid.boundingBox();
        const point = await centreOf(target);
        // WheelEvent.clientX uses integer CSS pixels in Chromium. Track the
        // domain point at that coordinate, not the span's fractional centre.
        point.x = Math.floor(point.x);
        const domain = page.getByTestId('trajectory-domain');
        const domainBefore = (await domain.boundingBox())!;
        const anchor = (point.x - domainBefore.x) / domainBefore.width;

        await page.mouse.move(point.x, point.y);
        // Three turns of 600px: exp(-2.7), about 15× the length per pixel.
        for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, -600);
        await expectZoomed(page, true);

        await expect
          .poll(async () => (await target.boundingBox())!.width)
          .toBeGreaterThan(before!.width * 5);
        const after = (await target.boundingBox())!;
        // The span that was under the pointer is still under it.
        expect(after.x).toBeLessThanOrEqual(point.x);
        expect(after.x + after.width).toBeGreaterThanOrEqual(point.x);
        const domainAfter = (await domain.boundingBox())!;
        // The same time coordinate stays under the actual pointer.
        expect(
          Math.abs(domainAfter.x + anchor * domainAfter.width - point.x),
        ).toBeLessThanOrEqual(2);
        await expectValueAtTrackEnd(page);
        // Zooming happens inside the strip: nothing below it moves.
        expect(
          (await page.getByTestId('trajectory-overview').boundingBox())!.height,
        ).toBe(128);
        expect((await grid.boundingBox())!.y).toBe(gridBefore!.y);
      });

      test('pans with the right button once zoomed @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        const centre = {
          x: plot.x + plot.width / 2,
          y: plot.y + plot.height / 2,
        };
        await page.mouse.move(centre.x, centre.y);
        await page.mouse.wheel(0, -600);
        await expectZoomed(page, true);

        const target = requestSpan(page, 20);
        const before = (await target.boundingBox())!;
        await page.mouse.move(centre.x, centre.y);
        await page.mouse.down({ button: 'right' });
        await page.mouse.move(centre.x - 100, centre.y, { steps: 8 });
        await page.mouse.up({ button: 'right' });

        await expect
          .poll(async () => (await target.boundingBox())!.x)
          .toBeLessThan(before.x - 90);
        const after = (await target.boundingBox())!;
        expect(Math.abs(after.x - (before.x - 100))).toBeLessThanOrEqual(3);
        // A pan is not a right click: nothing was filtered or cleared.
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
      });

      test('selects the same rows through the zoom @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        // Halve the length around turn 13, which keeps turns 11–15 in view.
        const anchor = await centreOf(requestSpan(page, 13));
        await page.mouse.move(anchor.x, anchor.y);
        await page.mouse.wheel(0, -462);
        await expectZoomed(page, true);
        const plot = await plotBox(page);
        for (const turn of [11, 15]) {
          const box = (await requestSpan(page, turn).boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(plot.x);
          expect(box.x + box.width).toBeLessThanOrEqual(plot.x + plot.width);
        }

        await narrow(page);

        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(NARROWED_ROWS),
        );
      });

      test('the reset button shows the whole run again @smoke', async ({
        page,
      }, testInfo) => {
        await openTrajectory(page, String(testInfo.project.use.baseURL));
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        await page.mouse.move(plot.x + plot.width / 2, plot.y + 10);
        await page.mouse.wheel(0, -900);
        await expectZoomed(page, true);
        const first = overviewSpans(page).first();
        const last = overviewSpans(page).last();
        // Zoomed around the middle, both ends of the run are out of view.
        expect((await first.boundingBox())!.x).toBeLessThan(plot.x);

        await page.getByTestId('trajectory-zoom-reset').click();

        await expectZoomed(page, false);
        const firstBox = (await first.boundingBox())!;
        const lastBox = (await last.boundingBox())!;
        expect(firstBox.x).toBeGreaterThanOrEqual(plot.x - 1);
        expect(lastBox.x + lastBox.width).toBeLessThanOrEqual(
          plot.x + plot.width + 1,
        );
        await expect(page.getByTestId('trajectory-zoom-reset')).toHaveAttribute(
          'aria-disabled',
          'true',
        );
        await expectValueAtTrackEnd(page);
      });
    });

    test.describe('real time', () => {
      /**
       * Real time runs from turn 1's request to turn 40's tool: 39 idle-laden
       * minutes plus the last turn's 1100 ms. Worked out from the fixture
       * apart from the code, so a change to the projection shows up here.
       */
      const CLOCK_TOTAL_MS = 39 * 60_000 + 1100;

      async function switchToClock(page: Page) {
        const toggle = page.getByTestId('trajectory-mode-clock');
        await toggle.click();
        await expect(toggle).toHaveAttribute('aria-pressed', 'true');
        return toggle;
      }

      const plotBox = async (page: Page) => {
        const box = await page.getByTestId('trajectory-plot').boundingBox();
        expect(box).not.toBeNull();
        return box!;
      };

      /** Halfway between two turns' request spans: in the idle minute. */
      async function between(page: Page, turn: number) {
        const [a, b] = await Promise.all([
          requestSpan(page, turn).boundingBox(),
          requestSpan(page, turn + 1).boundingBox(),
        ]);
        return { x: (a!.x + b!.x) / 2, y: a!.y + a!.height / 2 };
      }

      test('spreads the run over real time when switched @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const gridBefore = (await grid.boundingBox())!;

        await switchToClock(page);

        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const plot = await plotBox(page);
        const first = (await requestSpan(page, 1).boundingBox())!;
        const lastTool = (await overviewSpans(page).last().boundingBox())!;
        expect(Math.abs(first.x - plot.x)).toBeLessThanOrEqual(2);
        expect(
          Math.abs(lastTool.x + lastTool.width - (plot.x + plot.width)),
        ).toBeLessThanOrEqual(4);
        // A minute between turns is a minute of track.
        const [t20, t21] = await Promise.all([
          requestSpan(page, 20).boundingBox(),
          requestSpan(page, 21).boundingBox(),
        ]);
        expect(
          Math.abs(t21!.x - t20!.x - (plot.width * 60_000) / CLOCK_TOTAL_MS),
        ).toBeLessThanOrEqual(2);
        await expect(page.getByTestId('trajectory-overview-from')).toHaveText(
          /^\d{2}:\d{2}:\d{2}$/,
        );
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
        expect((await grid.boundingBox())!.y).toBe(gridBefore.y);
      });

      test('a selection in idle time empties the table and can be cleared @smoke', async ({
        page,
      }, testInfo) => {
        await openTrajectory(page, String(testInfo.project.use.baseURL));
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        await switchToClock(page);

        // At full width the idle minute is a few pixels; zoom in on turn 20
        // until it is wide enough to drag inside.
        const anchor = await centreOf(requestSpan(page, 20));
        await page.mouse.move(anchor.x, anchor.y);
        for (let i = 0; i < 3; i += 1) await page.mouse.wheel(0, -600);
        await expect(page.getByTestId('trajectory-domain')).toHaveAttribute(
          'data-zoomed',
          'true',
        );
        const tool20 = (await overviewSpans(page)
          .nth(2 * (20 - 1) + 1)
          .boundingBox())!;
        const request21 = (await requestSpan(page, 21).boundingBox())!;
        const from = { x: tool20.x + tool20.width + 6, y: anchor.y };
        const to = { x: request21.x - 6, y: anchor.y };
        expect(to.x - from.x).toBeGreaterThanOrEqual(20);

        await dragBetween(page, from, to);

        const empty = page.getByTestId('trajectory-range-empty');
        await expect(empty).toContainText(
          'No request or tool ran in the selected time.',
        );
        await expect(page.getByTestId('trajectory-range-status')).toHaveText(
          `Visible records 0 / window records ${TURNS * (ROWS_PER_TURN - 1)} (including context)`,
        );
        await expect(page.getByTestId('trajectory-rows')).toHaveCount(0);

        await empty.getByRole('button').click();

        await expect(empty).toHaveCount(0);
        await expect(page.getByTestId('trajectory-rows')).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
      });

      test('keeps the turns a real-time selection covers @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        await switchToClock(page);

        // From the idle minute before turn 12 to the one after turn 15:
        // turns 12–15 whole, each with its header, prompt, request and tool.
        await dragBetween(
          page,
          await between(page, 11),
          await between(page, 15),
        );

        await expect(grid).toHaveAttribute('aria-rowcount', String(4 * 4));
      });

      test('switching back cuts idle out again and drops the selection @smoke', async ({
        page,
      }, testInfo) => {
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
        );
        await expect(overviewSpans(page)).toHaveCount(2 * TURNS);
        const toggle = await switchToClock(page);
        await dragBetween(
          page,
          await between(page, 11),
          await between(page, 15),
        );
        await expect(grid).toHaveAttribute('aria-rowcount', String(4 * 4));

        const active = page.getByTestId('trajectory-mode-active');
        await active.click();

        await expect(toggle).toHaveAttribute('aria-pressed', 'false');
        await expect(active).toHaveAttribute('aria-pressed', 'true');
        await expect(page.getByTestId('trajectory-range')).toHaveCount(0);
        await expect(page.getByTestId('trajectory-overview-from')).toHaveText(
          '0',
        );
        await expect(grid).toHaveAttribute(
          'aria-rowcount',
          String(TURNS * ROWS_PER_TURN),
        );
        const plot = await plotBox(page);
        const lastTool = (await overviewSpans(page).last().boundingBox())!;
        expect(
          Math.abs(lastTool.x + lastTool.width - (plot.x + plot.width)),
        ).toBeLessThanOrEqual(4);
      });
    });
  });

  test.describe('walking back through pages', () => {
    /** Turns per served page; each page is a different run of records. */
    const PAGE_TURNS = 20;

    /**
     * Pages newest first, each older one reached by the cursor the one before
     * it handed out. Turn numbers, record ids and call ids never repeat across
     * pages: two pages of the same records would fold into one another by call
     * id and the row counts below would be measuring that instead.
     */
    function pageChain(
      count: number,
      overrides: Record<string, { status: number; withPage?: boolean }> = {},
    ): NonNullable<WebShellDaemonScenario['transcriptPage']> {
      const pageAt = (index: number) => {
        const firstTurn = (count - 1 - index) * PAGE_TURNS + 1;
        return {
          events: transcriptEvents(PAGE_TURNS, firstTurn),
          ...(index < count - 1
            ? { hasMore: true, nextCursor: `c${index + 1}` }
            : {}),
        };
      };
      const older: NonNullable<
        NonNullable<WebShellDaemonScenario['transcriptPage']>['older']
      > = {};
      for (let index = 1; index < count; index += 1) {
        const cursor = `c${index}`;
        const override = overrides[cursor];
        older[cursor] = override
          ? {
              status: override.status,
              ...(override.withPage ? { then: pageAt(index) } : {}),
            }
          : pageAt(index);
      }
      return { ...pageAt(0), older };
    }

    /** Cursors of the transcript reads the page has made so far. */
    function trackTranscriptCursors(page: Page): string[] {
      const cursors: string[] = [];
      page.on('request', (request) => {
        const url = new URL(request.url());
        if (/\/session\/[^/]+\/transcript\/?$/.test(url.pathname)) {
          cursors.push(url.searchParams.get('cursor') ?? '');
        }
      });
      return cursors;
    }

    test('browses bounded history while preserving queries and clearing old inspection @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(9),
        },
      );
      const panel = page.getByTestId('trajectory-panel');
      const older = panel.getByTestId('trajectory-window-older');
      const newer = panel.getByTestId('trajectory-window-newer');
      const latest = panel.getByTestId('trajectory-follow-status');
      const evidence = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/pr5-evidence',
      );
      mkdirSync(evidence, { recursive: true });
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await panel.screenshot({
        path: resolve(evidence, 'latest-fixture-en.png'),
      });
      await panel.getByTestId('trajectory-row-tool').last().click();
      const inspector = panel.getByTestId('trajectory-detail');
      await expect(
        inspector.locator('[data-section="input"] pre'),
      ).toContainText('note-180.txt');
      // Docked, details cover the toolbar; Back returns to it.
      await inspector.getByRole('button', { name: 'Back to records' }).click();
      const search = page.getByRole('searchbox', {
        name: 'Search loaded records',
      });
      await search.fill('note-180.txt');
      await expect(panel.getByTestId('trajectory-row-tool')).toHaveCount(1);
      await older.focus();
      await older.press('Enter');
      await expect(inspector).toHaveCount(0);
      await expect(search).toHaveValue('note-180.txt');
      await expect(panel.getByTestId('trajectory-filter-empty')).toBeVisible();
      await expect(older).toBeFocused();
      await expect(newer).toHaveAttribute('aria-disabled', 'true');
      await expect(panel.locator('[data-selected="true"]')).toHaveCount(0);
      await panel
        .getByTestId('trajectory-filter-empty')
        .getByRole('button', { name: 'Clear filters', exact: true })
        .click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect.poll(() => grid.evaluate((node) => node.scrollTop)).toBe(0);
      await panel.screenshot({
        path: resolve(evidence, 'history-fixture-en.png'),
      });

      await older.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '100');
      await expect(older).toHaveCount(0);
      await expect(panel.getByTestId('trajectory-older-bar')).toHaveText(
        'Start of session',
      );
      await expect(grid).toBeFocused();
      await newer.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(newer).toHaveAttribute('aria-disabled', 'true');
      expect(cursors.slice(-4)).toEqual(['c4', 'c5', 'c6', 'c7']);
      await latest.click();
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(latest).not.toHaveText('Earlier window');
      await expect(
        panel.getByRole('button', { name: 'Refresh', exact: true }),
      ).toBeVisible();
      await expect
        .poll(() => cursors.slice(-4))
        .toEqual(['', 'c1', 'c2', 'c3']);
      await expect
        .poll(() =>
          page.evaluate(() => {
            const element = document.activeElement;
            // The pill keeps focus while it stays; the records take it when
            // the pill goes away with the history state.
            return ['trajectory-follow-status', 'trajectory-rows'].includes(
              element?.getAttribute('data-testid') ?? '',
            );
          }),
        )
        .toBe(true);
    });

    test('retains the old details on navigation failure and retries only its failed page @smoke', async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 2400, height: 900 });
      await page
        .context()
        .grantPermissions(['clipboard-read', 'clipboard-write']);
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(9, { c5: { status: 500, withPage: true } }),
        },
      );
      const panel = page.getByTestId('trajectory-panel');
      await resizePanel(page, 1000);
      await panel.getByTestId('trajectory-row-tool').last().click();
      const inspector = panel.getByTestId('trajectory-detail');
      await expect(inspector).toHaveAttribute('data-presentation', 'side');
      const input = inspector.locator('[data-section="input"]');
      const before = await input.locator('pre').textContent();
      await panel.getByTestId('trajectory-window-older').click();
      const warnings = panel.getByTestId('trajectory-warnings');
      await warnings.click();
      const error = page.getByRole('dialog');
      await expect(error).toContainText('Transcript page is unavailable');
      await page.keyboard.press('Escape');
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(input.locator('pre')).toHaveText(before!);
      await input.getByRole('button', { name: 'Copy Input' }).click();
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(before);
      const evidence = resolve(
        process.cwd(),
        '../../.qwen/e2e-tests/pr5-evidence',
      );
      mkdirSync(evidence, { recursive: true });
      await panel.screenshot({
        path: resolve(evidence, 'failure-keeps-inspector-fixture-en.png'),
      });
      const calls = cursors.length;
      await warnings.click();
      await error
        .getByRole('button', { name: 'Try again', exact: true })
        .click();
      await expect(
        page.getByText('Transcript page is unavailable'),
      ).toHaveCount(0);
      await expect(inspector).toHaveCount(0);
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      expect(cursors.slice(calls)).toEqual(['c5', 'c6', 'c7']);
    });

    test('returning to latest supersedes a delayed historical page @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const configured = pageChain(9);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: configured,
        },
      );
      let release!: () => void;
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      await page.route('**/session/*/transcript?*', async (route) => {
        if (
          new URL(route.request().url()).searchParams.get('cursor') !== 'c4'
        ) {
          await route.fallback();
          return;
        }
        await gate;
        await route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({
            v: 1,
            sessionId: 'history-fixture',
            ...configured.older!['c4'],
          }),
        });
      });
      const requested = page.waitForRequest(
        (request) => new URL(request.url()).searchParams.get('cursor') === 'c4',
      );
      const panel = page.getByTestId('trajectory-panel');
      await panel.getByTestId('trajectory-window-older').click();
      await requested;
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      await expect(
        panel.getByTestId('trajectory-window-older'),
      ).toHaveAttribute('aria-disabled', 'true');
      const latestReads = cursors.filter((cursor) => cursor === '').length;
      await panel.getByRole('button', { name: 'Refresh', exact: true }).click();
      await expect
        .poll(() => cursors.filter((cursor) => cursor === '').length)
        .toBe(latestReads + 1);
      await expect(
        panel.getByTestId('trajectory-window-older'),
      ).not.toHaveAttribute('aria-disabled', 'true');
      const replied = page.waitForResponse(
        (response) =>
          new URL(response.url()).searchParams.get('cursor') === 'c4',
      );
      release();
      await replied;
      await expect(grid).toHaveAttribute('aria-rowcount', '400');
      // Superseded by the refresh: still the latest window, with nothing newer.
      await expect(panel.getByTestId('trajectory-window-newer')).toHaveCount(0);
      expect(cursors).not.toContain('c5');
      await grid.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await expect(await activeRowOf(page, grid)).toContainText(
        'Prompt number 101',
      );
    });

    for (const { language, theme } of [
      { language: 'en-US', theme: 'dark' },
      { language: 'zh-CN', theme: 'light' },
    ]) {
      test(`history controls fit narrow short panels in ${language} ${theme}`, async ({
        page,
      }, testInfo) => {
        await page.setViewportSize({ width: 1800, height: 600 });
        await page.addInitScript(
          ({ language, theme }) => {
            localStorage.setItem('qwen-code-web-shell-language', language);
            localStorage.setItem('qwen-code-web-shell-theme', theme);
          },
          { language, theme },
        );
        const grid = await openTrajectory(
          page,
          String(testInfo.project.use.baseURL),
          {
            transcriptPage: pageChain(9),
          },
        );
        const panel = page.getByTestId('trajectory-panel');
        await panel.getByTestId('trajectory-window-older').click();
        await expect(grid).toHaveAttribute('aria-rowcount', '400');
        const evidence = resolve(
          process.cwd(),
          '../../.qwen/e2e-tests/pr5-evidence',
        );
        mkdirSync(evidence, { recursive: true });
        for (const width of [320, 480]) {
          await panel.evaluate((node) => {
            node.scrollTop = 0;
          });
          const current = (await panel.boundingBox())!.width;
          const handle = (await page
            .locator('[role="separator"][aria-orientation="vertical"]')
            .last()
            .boundingBox())!;
          const x = handle.x + handle.width / 2;
          const y = handle.y + handle.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + current - width, y, { steps: 5 });
          await page.mouse.up();
          await expect
            .poll(async () => Math.round((await panel.boundingBox())!.width))
            .toBe(width);
          // Load earlier opens the records, Newer closes them, and the pill
          // returns to the latest window from anywhere.
          for (const testId of [
            'trajectory-window-older',
            'trajectory-follow-status',
            'trajectory-window-newer',
          ]) {
            await grid.evaluate((node, bottom) => {
              node.scrollTop = bottom ? node.scrollHeight : 0;
            }, testId === 'trajectory-window-newer');
            const button = panel.getByTestId(testId);
            await expect(button).toBeInViewport();
            const box = (await button.boundingBox())!;
            const panelBox = (await panel.boundingBox())!;
            expect(box.x).toBeGreaterThanOrEqual(panelBox.x);
            expect(box.x + box.width).toBeLessThanOrEqual(
              panelBox.x + panelBox.width + 1,
            );
          }
          await expect
            .poll(() =>
              panel.evaluate((node) => node.scrollWidth - node.clientWidth),
            )
            .toBeLessThanOrEqual(1);
          await panel.screenshot({
            path: resolve(
              evidence,
              `history-fixture-${language}-${theme}-${width}x600.png`,
            ),
          });
          await grid.scrollIntoViewIfNeeded();
          await grid.focus();
          await page.keyboard.press('Home');
          await page.keyboard.press('ArrowDown');
          await expect(await activeRowOf(page, grid)).toBeInViewport();
          await panel.screenshot({
            path: resolve(
              evidence,
              `history-records-fixture-${language}-${theme}-${width}x600.png`,
            ),
          });
        }
      });
    }

    test('folds every page it walked back through @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(3) },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(3 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await page.getByTestId('trajectory-about').click();
      await expect(page.getByRole('dialog')).toContainText(
        `${3 * PAGE_TURNS} turns`,
      );
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('trajectory-truncated')).toHaveCount(0);
      // The oldest page's first turn is in the table, not only the newest's.
      await grid.focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await expect(await activeRowOf(page, grid)).toContainText(
        'Prompt number 1',
      );
    });

    test('stops at the page cap and says so @smoke', async ({
      page,
    }, testInfo) => {
      const cursors = trackTranscriptCursors(page);
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(6) },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(4 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(page.getByTestId('trajectory-truncated')).toBeVisible();
      // Three older pages were read and the fourth cursor never asked for.
      expect(cursors).toContain('c3');
      expect(cursors).not.toContain('c4');
    });

    test('keeps the newer pages when an earlier one fails, and fills in on retry @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(2, { c1: { status: 500, withPage: true } }),
        },
      );

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(PAGE_TURNS * ROWS_PER_TURN),
      );
      const failed = page.getByTestId('trajectory-older-failed');
      await expect(failed).toBeVisible();
      // The newest page read fine: nothing is raised as an alert.
      await expect(
        page.getByTestId('trajectory-panel').getByRole('alert'),
      ).toHaveCount(0);

      await page.getByTestId('trajectory-older-retry').click();

      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(2 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(failed).toHaveCount(0);
    });

    test('opens whole, at the newest turn, after walking back @smoke', async ({
      page,
    }, testInfo) => {
      // Record every row count the grid ever shows, from before it exists.
      await page.addInitScript(() => {
        const seen: string[] = [];
        (
          window as unknown as { __trajectoryRowCounts: string[] }
        ).__trajectoryRowCounts = seen;
        new MutationObserver(() => {
          const grid = document.querySelector(
            '[data-testid="trajectory-rows"]',
          );
          const count = grid?.getAttribute('aria-rowcount');
          if (count && seen[seen.length - 1] !== count) seen.push(count);
        }).observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['aria-rowcount'],
        });
      });
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        { transcriptPage: pageChain(3) },
      );
      const total = String(3 * PAGE_TURNS * ROWS_PER_TURN);
      await expect(grid).toHaveAttribute('aria-rowcount', total);

      // No smaller table ever showed first: the walk lands once, whole.
      const counts = await page.evaluate(
        () =>
          (window as unknown as { __trajectoryRowCounts: string[] })
            .__trajectoryRowCounts,
      );
      expect(counts).toEqual([total]);
      const lastRow = mountedRows(page).last();
      await expect(lastRow).toHaveAttribute('aria-rowindex', total);
      await expect(lastRow).toBeInViewport();
    });

    test('holds the grid still when a refresh changes what the bar says @smoke', async ({
      page,
    }, testInfo) => {
      const grid = await openTrajectory(
        page,
        String(testInfo.project.use.baseURL),
        {
          transcriptPage: pageChain(2, { c1: { status: 500, withPage: true } }),
        },
      );
      const bar = page.getByTestId('trajectory-older-bar');
      await expect(page.getByTestId('trajectory-older-failed')).toBeVisible();
      const before = await Promise.all([bar.boundingBox(), grid.boundingBox()]);

      await page
        .getByTestId('trajectory-panel')
        .getByRole('button', { name: 'Refresh' })
        .click();
      await expect(grid).toHaveAttribute(
        'aria-rowcount',
        String(2 * PAGE_TURNS * ROWS_PER_TURN),
      );
      await expect(bar).toHaveText('Start of session');

      const after = await Promise.all([bar.boundingBox(), grid.boundingBox()]);
      expect(before[0]!.height).toBe(34);
      expect(after[0]!.height).toBe(34);
      expect(after[1]!.y).toBe(before[1]!.y);
    });
  });
});

test.describe('collapsible waterfall', () => {
  test('preserves inspector and clipboard while folding and reveals the original record @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    const grid = await openTrajectory(
      page,
      String(testInfo.project.use.baseURL),
      { transcriptPage: { events: transcriptEvents(2) } },
    );
    await resizePanel(page, 960);
    const totals = await page.getByTestId('trajectory-metrics').textContent();
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    const input = inspector.locator('[data-section="input"]');
    const content = await input.locator('pre').textContent();
    await page
      .getByTestId('trajectory-row-request')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(grid).toHaveAttribute('aria-rowcount', '8');
    await expect(page.getByTestId('trajectory-range-status')).toHaveText(
      /^Visible records \d+ \/ window records 8/,
    );
    await expect(inspector).toContainText(
      'The group containing this record is collapsed.',
    );
    await expect(input.locator('pre')).toHaveText(content!);
    await input.getByRole('button', { name: 'Copy Input' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      content,
    );
    await expect(page.getByTestId('trajectory-metrics')).toHaveText(totals!);
    await inspector.getByRole('button', { name: 'Expand and locate' }).click();
    await expect(grid).toHaveAttribute('aria-rowcount', '10');
    await expect(
      page.locator(`[data-row-key="${key}"][data-selected="true"]`),
    ).toBeInViewport();
    await expect(inspector).not.toContainText('is collapsed');
  });

  test('shares viewport through rapid wheel, resize, mode changes and reset @smoke', async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL));
    await resizePanel(page, 960);
    const plot = page.getByTestId('trajectory-plot');
    const cell = page.getByTestId('trajectory-waterfall-cell').last();
    const before = Number(await plot.getAttribute('data-to'));
    const box = (await plot.boundingBox())!;
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
    for (let i = 0; i < 3; i++) await page.mouse.wheel(0, -240);
    await expect
      .poll(
        async () =>
          Number(await plot.getAttribute('data-to')) -
          Number(await plot.getAttribute('data-from')),
      )
      .toBeLessThan(before * 0.5);
    await expect
      .poll(async () => await cell.getAttribute('data-from'))
      .toBe(await plot.getAttribute('data-from'));
    await expect(cell).toHaveAttribute(
      'data-to',
      (await plot.getAttribute('data-to'))!,
    );
    const from = await plot.getAttribute('data-from');
    const to = await plot.getAttribute('data-to');
    await resizePanel(page, 320);
    await expect(cell).not.toBeVisible();
    await resizePanel(page, 480);
    await expect(cell).not.toBeVisible();
    await resizePanel(page, 960);
    await expect(cell).toBeVisible();
    await expect(cell).toHaveAttribute('data-from', from!);
    await expect(cell).toHaveAttribute('data-to', to!);
    await page.getByTestId('trajectory-mode-clock').click();
    await expect(plot).toHaveAttribute('data-from', '0');
    await expect
      .poll(async () => await cell.getAttribute('data-to'))
      .toBe(await plot.getAttribute('data-to'));
    await page.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await expect(plot).not.toHaveAttribute('data-from', '0');
    await page
      .getByRole('button', { name: 'Show the whole run', exact: true })
      .click();
    await expect(plot).toHaveAttribute('data-from', '0');
    await expect
      .poll(async () => await cell.getAttribute('data-to'))
      .toBe(await plot.getAttribute('data-to'));
  });

  test('expands both a folded turn and request when overview selects a hidden row @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const grid = page.getByTestId('trajectory-rows');
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await page
      .getByTestId('trajectory-row-request')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await page
      .getByTestId('trajectory-turn')
      .last()
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(grid).toHaveAttribute('aria-rowcount', '6');
    const overview = page.locator(
      `[data-testid="trajectory-span"][data-row-key="${key}"]`,
    );
    await overview.click({ force: true });
    await expect(grid).toHaveAttribute('aria-rowcount', '10');
    await expect(
      page.locator(`[data-row-key="${key}"][data-selected="true"]`),
    ).toBeInViewport();
  });
});

test.describe('trajectory search and filters', () => {
  test('keeps unfiltered navigation disabled and preserves the original fold @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const filters = page.locator('[data-trajectory-filters]');
    await expect(filters.getByRole('status').first()).toBeEmpty();
    await expect(
      filters.getByRole('button', { name: 'Next', exact: true }),
    ).toHaveCount(0);
    const request = page.getByTestId('trajectory-row-request').first();
    await request.getByRole('button', { name: /^Collapse/ }).click();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.press('Enter');
    await expect(
      request.getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await search.fill('note-1.txt');
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(1);
    await filters
      .getByRole('button', { name: 'Clear search', exact: true })
      .click();
    await expect(
      request.getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await expect(filters.getByRole('status').first()).toBeEmpty();
  });

  test('temporarily expands matches, navigates with input focus and restores folding @smoke', async ({
    page,
  }, testInfo) => {
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    const request = page.getByTestId('trajectory-row-request').last();
    await request.getByRole('button', { name: /^Collapse/ }).click();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.fill('note-2.txt');
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(1);
    await expect(page.getByTestId('trajectory-row-request')).toHaveAttribute(
      'data-context',
      'true',
    );
    await page
      .getByTestId('trajectory-row-request')
      .getByRole('button', { name: /^Collapse/ })
      .click();
    await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(0);
    await search.press('Enter');
    await expect(search).toBeFocused();
    await expect(
      page.locator('[data-testid="trajectory-row-tool"][data-selected="true"]'),
    ).toBeInViewport();
    await expect(page.getByTestId('trajectory-detail')).toHaveCount(0);
    await page
      .getByRole('button', { name: 'Clear search', exact: true })
      .click();
    await expect(
      page
        .getByTestId('trajectory-row-request')
        .last()
        .getByRole('button', { name: /^Expand/ }),
    ).toBeVisible();
    await search.fill('impossible phrase');
    await expect(page.getByTestId('trajectory-filter-empty')).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Next', exact: true }),
    ).toBeDisabled();
  });

  test('preserves hidden detail and clipboard, then overview clears diagnostic filters @smoke', async ({
    page,
  }, testInfo) => {
    await page
      .context()
      .grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.setViewportSize({ width: 2400, height: 900 });
    await openTrajectory(page, String(testInfo.project.use.baseURL), {
      transcriptPage: { events: transcriptEvents(2) },
    });
    await resizePanel(page, 1000);
    const tool = page.getByTestId('trajectory-row-tool').last();
    const key = await tool.getAttribute('data-row-key');
    await tool.click();
    const inspector = page.getByTestId('trajectory-detail');
    await expect(inspector).toHaveAttribute('data-presentation', 'side');
    const input = inspector.locator('[data-section="input"]');
    const content = await input.locator('pre').textContent();
    const search = page.getByRole('searchbox', {
      name: 'Search loaded records',
    });
    await search.fill('qwen3.8-max');
    await chooseFilter(page, 'Record type', 'Requests');
    await chooseFilter(page, 'Execution status', 'Success');
    await expect(inspector).toContainText(
      'This record does not match the current filters.',
    );
    await expect(input.locator('pre')).toHaveText(content!);
    await input.getByRole('button', { name: 'Copy Input' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      content,
    );
    await page
      .locator(`[data-testid="trajectory-span"][data-row-key="${key}"]`)
      .click({ force: true });
    await expect(search).toHaveValue('');
    await expectFilter(page, 'Record type', 'All types');
    await expectFilter(page, 'Execution status', 'All statuses');
    await expect(
      page.locator(
        `[data-testid="trajectory-row-tool"][data-row-key="${key}"][data-selected="true"]`,
      ),
    ).toBeInViewport();
    await expect(inspector).not.toContainText('does not match');
  });
});

test('intersects type and recorded status without treating context as a hit @smoke', async ({
  page,
}, testInfo) => {
  await openTrajectory(page, String(testInfo.project.use.baseURL), {
    transcriptPage: { events: transcriptEvents(2) },
  });
  await chooseFilter(page, 'Record type', 'Tools');
  await chooseFilter(page, 'Execution status', 'Success');
  await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(2);
  await expect(page.getByTestId('trajectory-row-request')).toHaveCount(2);
  await expect(
    page.getByTestId('trajectory-row-request').first(),
  ).toHaveAttribute('data-context', 'true');
  await expect(page.locator('[data-trajectory-filters]')).toContainText(
    '2 matches',
  );
  await chooseFilter(page, 'Execution status', 'Failed');
  await expect(page.getByTestId('trajectory-filter-empty')).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Next', exact: true }),
  ).toBeDisabled();
  // The open Filter popover covers the list.
  await page.keyboard.press('Escape');
  await page
    .getByTestId('trajectory-filter-empty')
    .getByRole('button', { name: 'Clear filters', exact: true })
    .click();
  await expect(page.getByTestId('trajectory-row-tool')).toHaveCount(2);
  await expectFilter(page, 'Record type', 'All types');
});
