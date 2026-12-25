// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../../i18n';
import { TrajectoryPanel } from './TrajectoryPanel';
import type { TrajectoryNavigation } from '../../trajectory/trajectory-links';
import {
  mounted,
  page,
  text,
  timingFrame,
  toolCall,
  userText,
} from './trajectory-panel-test-helpers';

async function mountPanel(
  loadPage: TrajectoryNavigation['loader'],
  navigation?: Omit<TrajectoryNavigation, 'loader'>,
) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push({ root, container });
  await act(async () =>
    root.render(
      <I18nProvider language="en">
        <TrajectoryPanel
          loadPage={loadPage}
          {...(navigation
            ? { navigation: { ...navigation, loader: loadPage } }
            : {})}
        />
      </I18nProvider>,
    ),
  );
  return container;
}

describe('chat jump landing', () => {
  it('keeps the target for the retry when the first read failed', async () => {
    let attempt = 0;
    const loadPage = async () => {
      attempt++;
      if (attempt === 1)
        return page([], { partial: true, replayError: 'truncated frame' });
      return page([toolCall('call_1', 'read_file', 'Read note', 'r1')]);
    };
    const consume = vi.fn();
    const container = await mountPanel(loadPage, {
      sessionId: 's',
      target: { callId: 'call_1' },
      consume,
      locate: () => true,
    });
    // Nothing to search yet: spending the jump here would leave the retry
    // with no target and the reader with no selection.
    expect(consume).not.toHaveBeenCalled();
    const retry = Array.from(container.querySelectorAll('button')).find(
      (node) => node.textContent === 'Try again',
    )!;
    await act(async () => retry.click());
    expect(consume).toHaveBeenCalledTimes(1);
    const selected = container.querySelector('[data-selected="true"]')!;
    expect(text(selected)).toContain('Read note');
  });

  it('still locates over rows retained after a failed refresh', async () => {
    let fail = false;
    const loadPage = async () => {
      if (fail) throw new Error('offline');
      return page([toolCall('call_1', 'read_file', 'Read note', 'r1')]);
    };
    const consume = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const draw = (target?: { callId: string }) =>
      act(async () =>
        root.render(
          <I18nProvider language="en">
            <TrajectoryPanel
              loadPage={loadPage}
              navigation={{
                sessionId: 's',
                loader: loadPage,
                ...(target ? { target } : {}),
                consume,
                locate: () => true,
              }}
            />
          </I18nProvider>,
        ),
      );
    await draw();
    fail = true;
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('[aria-label="Refresh"]')!
        .click(),
    );
    expect(container.querySelector('[data-row-key]')).not.toBeNull();
    // The records are still on screen, so a jump must still land on them.
    await draw({ callId: 'call_1' });
    expect(consume).toHaveBeenCalledTimes(1);
    expect(text(container.querySelector('[data-selected="true"]'))).toContain(
      'Read note',
    );
  });

  it('clears the selection when a later target matches nothing', async () => {
    const loadPage = async () =>
      page([toolCall('call_1', 'read_file', 'Read note', 'r1')]);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    mounted.push({ root, container });
    const draw = (target: { callId: string }) =>
      act(async () =>
        root.render(
          <I18nProvider language="en">
            <TrajectoryPanel
              loadPage={loadPage}
              navigation={{
                sessionId: 's',
                loader: loadPage,
                target,
                consume: () => {},
                locate: () => true,
              }}
            />
          </I18nProvider>,
        ),
      );
    // First establish a real selection, so the clearing assertion observes
    // a transition rather than an initially-empty state.
    await draw({ callId: 'call_1' });
    expect(container.querySelector('[data-selected="true"]')).not.toBeNull();
    // Open the drill-in inspector on the landed row so the records really
    // are inert before the miss; without this the assertion cannot fail.
    const landed = container.querySelector('[data-selected="true"]')!;
    await act(async () => {
      landed.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container
        .querySelector('[data-testid="trajectory-rows"]')!
        .closest('[inert]'),
    ).not.toBeNull();
    await draw({ callId: 'absent' });
    expect(container.textContent).toContain('No unique match');
    expect(container.querySelector('[data-selected="true"]')).toBeNull();
    // The table must stay operable: a stale selection would keep the records
    // wrapper inert. The grid never sets aria-disabled, so pin the real
    // mechanism instead of an attribute that is always absent.
    const grid = container.querySelector('[data-testid="trajectory-rows"]')!;
    expect(grid.closest('[inert]')).toBeNull();
    expect(grid.querySelectorAll('[role="row"]').length).toBeGreaterThan(0);
  });
});

describe('Workflow origins', () => {
  it('shows the non-adjacent origin only for the loaded call without loading more', async () => {
    const loadPage = vi.fn(async () =>
      page(
        [
          userText('prepare', 'one'),
          timingFrame({ kind: 'request', durationMs: 10 }, 'prepare'),
          userText('launch', 'two'),
          timingFrame({ kind: 'request', durationMs: 100 }, 'main'),
          toolCall('batch-east', 'workflow', 'Workflow', 'spawn'),
          userText('wait', 'three'),
          timingFrame({ kind: 'request', durationMs: 20 }, 'wait'),
          userText('follow up', 'four'),
          ...['batch-east', 'missing'].map((callId) =>
            timingFrame(
              {
                kind: 'request',
                durationMs: 17,
                subagentId: `workflow-agent-0123456789abcdef-${callId}`,
              },
              callId,
            ),
          ),
        ],
        { hasMore: true },
      ),
    );
    const container = await mountPanel(loadPage);
    const child = container.querySelector('[data-row-key="req:batch-east"]');
    const missing = container.querySelector('[data-row-key="req:missing"]');
    expect(text(missing)).toContain('Parent call not located');
    expect(text(child)).not.toContain('Parent call not located');
    expect(text(child)).toContain('Workflow · Turn 2');
    expect(
      child?.querySelector(
        '[title="Workflow · Turn 2 — Parent call ID: batch-east"]',
      ),
    ).toBeTruthy();
    expect(loadPage).toHaveBeenCalledTimes(1);
  });
});

describe('row token metrics', () => {
  it('does not report an unfilled output as a measured zero', async () => {
    const events = [
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            timing: {
              kind: 'request',
              durationMs: 50,
              startedAt: 1,
              model: 'm',
              status: 'ok',
            },
            'qwen.session.recordId': 'request-1',
          },
        },
      },
      {
        v: 1,
        type: 'session_update',
        data: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: '' },
          _meta: {
            usage: { inputTokens: 1000, outputTokens: 0 },
            usageMissing: ['output'],
            'qwen.session.recordId': 'usage-1',
          },
        },
      },
    ];
    const container = await mountPanel(async () => page(events as never));
    expect(
      container.querySelector(
        '[data-testid="trajectory-row-request"] [data-testid="trajectory-row-metrics"]',
      )?.textContent,
    ).toContain('1.0k → —');
  });
});

describe('collapsed detail sections', () => {
  it('offers copy for a collapsed input and copies exactly what it shows', async () => {
    const written: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (value: string) => void written.push(value) },
    });
    const long = 'x'.repeat(6000);
    const edit = {
      v: 1,
      type: 'session_update',
      data: {
        sessionUpdate: 'tool_call',
        toolCallId: 'edit_1',
        title: 'Edit: note.txt',
        status: 'completed',
        rawInput: { file_path: 'note.txt', new_string: long },
        _meta: {
          toolName: 'edit',
          qwenTranscript: { sourceRecordIds: ['e1'] },
          'qwen.session.recordId': 'e1',
        },
      },
    };
    const container = await mountPanel(async () => page([edit as never]));
    await act(async () =>
      container.querySelector<HTMLElement>('[data-row-key]')!.click(),
    );
    const detail = container.querySelector(
      '[data-testid="trajectory-detail"]',
    )!;
    // Raw JSON is collapsed by construction, so it exercises the branch that
    // used to render a summary with no copy action at all.
    for (const key of ['input', 'raw']) {
      const section = detail.querySelector(`[data-section="${key}"]`)!;
      const copy = Array.from(section.querySelectorAll('button')).find((node) =>
        /Copy/.test(node.getAttribute('aria-label') ?? ''),
      );
      expect(copy).toBeDefined();
      await act(async () => copy!.click());
      const shown = section.querySelector('pre')?.textContent ?? '';
      expect(shown.length).toBeGreaterThan(0);
      expect(written.at(-1)).toBe(shown);
    }
    const input = detail.querySelector('[data-section="input"]')!;
    expect(input.querySelector('pre')!.textContent!.length).toBeLessThan(
      long.length,
    );
  });
});

describe('cancelled turn copy', () => {
  const CASES = [
    { reason: undefined, copy: 'Request stopped' },
    { reason: 'user', copy: 'You cancelled this request' },
    { reason: 'permission_timeout', copy: 'Timed out waiting for approval' },
    { reason: 'question_timeout', copy: 'Timed out waiting for your answer' },
  ] as const;

  const cancelledTurn = (reason: string | undefined) => ({
    v: 1,
    type: 'prompt_cancelled',
    data: {
      promptId: 'p1',
      cancelledAt: 12_000,
      elapsedMs: 11_000,
      ...(reason === undefined ? {} : { reason }),
      _meta: { 'qwen.session.recordId': 'r2' },
    },
  });

  for (const { reason, copy } of CASES) {
    // The reducer fills `block.reason` with the wire enum, and both the fold
    // row and the inspector used to print that enum verbatim.
    it(`localizes a ${reason ?? 'reason-less'} cancel in the row and inspector`, async () => {
      const container = await mountPanel(async () =>
        page([
          userText('Inspect the project', 'r1'),
          cancelledTurn(reason) as never,
        ]),
      );
      const rows = container.querySelectorAll('[data-row-key]');
      const row = rows[rows.length - 1]!;
      expect(text(row)).toContain(copy);
      if (reason !== undefined) expect(text(row)).not.toContain(reason);
      await act(async () => row.click());
      const detail = container.querySelector(
        '[data-testid="trajectory-detail"]',
      )!;
      expect(text(detail)).toContain(copy);
    });
  }
});
