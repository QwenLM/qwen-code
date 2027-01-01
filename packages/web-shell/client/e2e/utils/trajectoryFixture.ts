/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, type Locator, type Page } from './test';
import type { DaemonEvent } from '@qwen-code/sdk/daemon';
import {
  createWebShellDaemonScenario,
  installMockDaemon,
  type WebShellDaemonScenario,
} from './mockDaemon';

/**
 * Turns in the served page. Five rows each — header, prompt, request, answer,
 * tool — is well past what fits, which is the point: the grid is virtualized,
 * so every assertion about scrolling needs rows that are not all mounted.
 */
export const TURNS = 40;
export const ROWS_PER_TURN = 5;
/**
 * Turns start a minute apart and each is busy for about a second, so the
 * overview's idle-time cut is what makes the spans wide enough to click.
 */
export const SESSION_START = 1_760_000_000_000;
export const turnStart = (turn: number) => SESSION_START + turn * 60_000;

export function sessionUpdate(update: Record<string, unknown>): DaemonEvent {
  return {
    v: 1,
    type: 'session_update',
    data: update,
  } as unknown as DaemonEvent;
}

// Daemon tool calls and results have distinct record IDs but share a call ID.
// A segment ID would identify a separate Managed tool occurrence on each frame.
function toolRecordMeta(recordId: string) {
  return {
    qwenTranscript: { sourceRecordIds: [recordId] },
    'qwen.session.recordId': recordId,
  };
}

export function recordMeta(recordId: string): Record<string, unknown> {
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
export function transcriptEvents(turns: number, firstTurn = 1): DaemonEvent[] {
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
        _meta: { toolName: 'read_file', ...toolRecordMeta(`rec-${turn}-call`) },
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
        _meta: {
          toolName: 'read_file',
          ...toolRecordMeta(`rec-${turn}-result`),
        },
      }),
    );
  }
  return events;
}

export type FilterGroup = 'Record type' | 'Execution status' | 'Slow calls';

/** Picks a facet in the toolbar's Filter popover, opening it when needed. */
export async function chooseFilter(
  page: Page,
  group: FilterGroup,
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

export async function expectFilter(
  page: Page,
  group: FilterGroup,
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

export async function openTrajectory(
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
    .getByRole('button', {
      name: /Toggle right panel|切换右侧扩展区|Переключить правую панель/,
    })
    .click();
  await page.getByTestId('right-panel-open-trajectory').click();
  const grid = page.getByTestId('trajectory-rows');
  await expect(grid).toBeVisible();
  return grid;
}

export function overviewSpans(page: Page): Locator {
  return page.locator(
    '[data-testid="trajectory-overview"] [data-testid="trajectory-span"]',
  );
}

export async function activeRowOf(page: Page, grid: Locator): Promise<Locator> {
  await expect(grid).toHaveAttribute('aria-activedescendant', /.+/);
  const active = await grid.getAttribute('aria-activedescendant');
  // Matched as an attribute, not as `#id`: React's `useId` puts colons in
  // the value, which a CSS id selector cannot carry.
  return page.locator(`[id="${active}"]`);
}

/** The right panel's edge; the details split has a handle of its own. */
export const RIGHT_PANEL_HANDLE =
  '[role="separator"][aria-orientation="vertical"]:not([aria-label="Resize details"])';

export async function resizePanel(page: Page, width: number) {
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
export function mountedRows(page: Page): Locator {
  return page.locator('[data-testid="trajectory-rows"] [role="row"]');
}
