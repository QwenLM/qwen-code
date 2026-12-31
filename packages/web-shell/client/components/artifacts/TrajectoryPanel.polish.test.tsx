// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { act } from 'react';
import {
  FileTextIcon,
  PencilIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon,
} from 'lucide-react';
import { toolIcon } from './TrajectoryPanel';
import type { TrajectoryToolRow } from '../../trajectory/types';
import {
  page,
  render,
  timingFrame,
  toolCall,
  userText,
} from './trajectory-panel-test-helpers';

describe('trajectory polish affordances', () => {
  const toolRow = (
    toolName: string,
    extra: Partial<TrajectoryToolRow> = {},
  ): TrajectoryToolRow => ({
    kind: 'tool',
    key: `tool:${toolName}`,
    turnIndex: 1,
    depth: 0,
    block: {
      kind: 'tool',
      id: `b:${toolName}`,
      toolCallId: `call:${toolName}`,
      title: toolName,
      toolName,
      status: 'completed',
      preview: {},
      rawInput: {},
      rawOutput: {},
    } as TrajectoryToolRow['block'],
    ...extra,
  });

  it('maps each tool kind and subagent row to its distinct icon', () => {
    expect(toolIcon(toolRow('read_file'))).toBe(FileTextIcon);
    expect(toolIcon(toolRow('edit'))).toBe(PencilIcon);
    expect(toolIcon(toolRow('write_file'))).toBe(PencilIcon);
    expect(toolIcon(toolRow('run_shell_command'))).toBe(TerminalIcon);
    expect(toolIcon(toolRow('custom_tool'))).toBe(WrenchIcon);
    expect(
      toolIcon(
        toolRow('task', {
          subagentSummary: { requests: 1, tools: 2, requestMs: 100 },
        }),
      ),
    ).toBe(UsersIcon);
    expect(
      toolIcon(
        toolRow('task', {
          block: {
            ...toolRow('task').block,
            subagentType: 'explore',
          } as TrajectoryToolRow['block'],
        }),
      ),
    ).toBe(UsersIcon);
  });

  it('marks each row kind and emphasizes only the request duration', async () => {
    const container = await render(async () =>
      page([
        userText('go', 'rec-1'),
        timingFrame(
          {
            kind: 'request',
            startedAt: 1_700_000_000_000,
            durationMs: 1000,
            ttftMs: 400,
          },
          'rec-2',
        ),
        toolCall('call-1', 'read_file', 'Read note', 'rec-3'),
      ]),
    );
    for (const kind of ['user', 'request', 'tool']) {
      expect(
        container
          .querySelector(`[data-testid="trajectory-row-${kind}"]`)
          ?.getAttribute('data-kind'),
      ).toBe(kind);
    }
    const metrics = container.querySelector<HTMLElement>(
      '[data-testid="trajectory-row-request"] [data-testid="trajectory-row-metrics"]',
    )!;
    const strong = metrics.querySelector('strong');
    expect(strong?.textContent).toBe('1.0s');
    expect(strong?.textContent).not.toContain('First token');
    expect(metrics.querySelectorAll('strong')).toHaveLength(1);
    expect(metrics.textContent).toContain('First token 400ms');

    // The ruler exists only while timed rows remain in the filtered list.
    expect(
      container.querySelector('[data-testid="trajectory-ruler"]'),
    ).not.toBeNull();
    const input = container.querySelector<HTMLInputElement>(
      'input[type="search"]',
    )!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!.call(input, 'no such record anywhere');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-testid="trajectory-filter-empty"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-ruler"]'),
    ).toBeNull();
  });

  it('omits the ruler when rows carry no timing span', async () => {
    const container = await render(async () => page([userText('go', 'rec-1')]));
    expect(
      container.querySelector('[data-testid="trajectory-row-user"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('[data-testid="trajectory-ruler"]'),
    ).toBeNull();
  });
});
