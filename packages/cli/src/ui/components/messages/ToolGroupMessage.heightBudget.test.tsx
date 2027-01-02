/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import type React from 'react';
import { autoApprovalReviewDelayMs } from '../../opentui/auto-approval-ui.js';
import { ToolGroupMessage } from './ToolGroupMessage.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { StreamingState, ToolCallStatus } from '../../types.js';
import type { Config } from '@qwen-code/qwen-code-core';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import type { LoadedSettings } from '../../../config/settings.js';

/**
 * The `ui.showToolCallArgs` args row renders through the REAL ToolMessage here
 * — the sibling `ToolGroupMessage.test.tsx` mocks that component away, so it
 * cannot see how tall the row actually draws.
 *
 * `ToolGroupMessage` budgets height as
 * `availableTerminalHeight - staticHeight - countOneLineToolCalls`, hands the
 * remainder to the result renderers only, and counts a tool with no
 * `resultDisplay` as exactly one line. The args row is outside both, so while
 * its only bound was 1000 *characters* a single pending batch drew far past the
 * viewport (six calls measured ~72 rows into a 20-row frame). Once the live,
 * non-`<Static>` frame exceeds the terminal height, ink's
 * `shouldClearTerminalForFrame` wipes scrollback on every repaint (#5798).
 */
describe('ToolGroupMessage height budget under ui.showToolCallArgs', () => {
  const AVAILABLE_TERMINAL_HEIGHT = 20;
  const CONTENT_WIDTH = 100;

  const mockConfig = {
    getShouldUseNodePtyShell: () => false,
  } as unknown as Config;

  const renderWithArgsSetting = (
    component: React.ReactElement,
    showToolCallArgs: boolean,
  ) =>
    render(
      <SettingsContext.Provider
        value={{ merged: { ui: { showToolCallArgs } } } as LoadedSettings}
      >
        <ConfigContext.Provider value={mockConfig}>
          <StreamingContext.Provider value={StreamingState.Responding}>
            {component}
          </StreamingContext.Provider>
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

  // Six executing edits, each with an args payload far past the character cap
  // — the shape the reviewer's probe used.
  const pendingBatch: IndividualToolCallDisplay[] = Array.from(
    { length: 6 },
    (_unused, i) => ({
      callId: `edit-${i}`,
      name: 'Edit',
      description: `file${i}.ts`,
      resultDisplay: undefined,
      status: ToolCallStatus.Executing,
      confirmationDetails: undefined,
      renderOutputAsMarkdown: false,
      args: {
        file_path: `file${i}.ts`,
        old_string: 'a'.repeat(2000),
        new_string: 'b'.repeat(2000),
      },
    }),
  );

  const frameLines = (frame: string) => frame.split('\n').length;

  it('reserves Auto rows before allocating the remaining height to results', () => {
    const tools = pendingBatch.slice(0, 3).map((tool, index) => ({
      ...tool,
      resultDisplay: index === 0 ? 'result line\n'.repeat(40) : undefined,
    }));
    const frameFor = (calls: IndividualToolCallDisplay[]) =>
      renderWithArgsSetting(
        <ToolGroupMessage
          groupId={1}
          toolCalls={calls}
          contentWidth={CONTENT_WIDTH}
          isFocused
          isPending
          availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
        />,
        false,
      ).lastFrame() ?? '';
    const frame = frameFor(
      tools.map((tool) => ({
        ...tool,
        autoApproval: {
          id: tool.callId,
          result: 'approved',
          source: 'policy',
          stages: [],
        },
      })),
    );
    expect(frame.match(/Auto · approved/g)).toHaveLength(3);
    expect(frame).toContain('result line');
    expect(frameLines(frame)).toBe(frameLines(frameFor(tools)));
    expect(frameLines(frame)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
  });

  it('keeps two inline args rows per tool in a roomy Auto group', () => {
    const tools = pendingBatch.slice(0, 3).map((tool, index) => ({
      ...tool,
      autoApproval:
        index === 0
          ? {
              id: tool.callId,
              result: 'approved' as const,
              source: 'policy' as const,
              stages: [],
            }
          : undefined,
    }));
    const { lastFrame, unmount } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={tools}
        contentWidth={CONTENT_WIDTH}
        isFocused
        isPending
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      true,
    );
    const frame = lastFrame() ?? '';
    expect(frame.match(/Auto · approved/g)).toHaveLength(1);
    expect(frameLines(frame)).toBe(10);
    expect(frameLines(frame)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
    unmount();
  });

  it.each([20, 16, 15])(
    'preserves MCP headers and results around Auto in a %i-row live frame',
    (height) => {
      const tools = Array.from({ length: 7 }, (_, index) => ({
        confirmationDetails: undefined,
        callId: String(index),
        name: 'mcp__test__run',
        description: 'row' + index,
        status: index < 4 ? ToolCallStatus.Success : ToolCallStatus.Executing,
        resultDisplay: index < 4 ? 'result line\n'.repeat(40) : undefined,
        autoApproval: {
          id: String(index),
          result: 'approved' as const,
          source: 'policy' as const,
          stages: [],
        },
      }));
      const group = (
        <ToolGroupMessage
          groupId={1}
          toolCalls={tools}
          contentWidth={CONTENT_WIDTH}
          isPending
          availableTerminalHeight={height}
        />
      );
      const frame = renderWithArgsSetting(group, false).lastFrame() ?? '';
      const noAutoRow = height === 15;
      expect(frame.match(/row\d\b/g)).toEqual(
        tools.map((tool) => tool.description),
      );
      if (noAutoRow) {
        expect(frame).not.toContain('Auto');
        expect(frame.match(/result line/g)).toHaveLength(8);
        const withoutAutoFrame =
          renderWithArgsSetting(
            <ToolGroupMessage
              groupId={1}
              toolCalls={tools.map((tool) => ({
                ...tool,
                autoApproval: undefined,
              }))}
              contentWidth={CONTENT_WIDTH}
              isPending
              availableTerminalHeight={height}
            />,
            false,
          ).lastFrame() ?? '';
        expect(frame).toBe(withoutAutoFrame);
        expect(frameLines(frame)).toBe(19);
        return;
      }
      expect(frame).toContain('Auto · 7/7 · 7 approved');
      expect(frame.match(/result line/g)).toHaveLength(4);
      expect(frameLines(frame)).toBeLessThanOrEqual(height);
      const capped = renderWithArgsSetting(
        <Box
          flexDirection="column"
          flexShrink={0}
          maxHeight={height}
          overflow="hidden"
        >
          {group}
        </Box>,
        false,
      );
      expect(capped.lastFrame()).toBe(frame);
    },
  );

  it('keeps tool output intact when no Auto row can fit', () => {
    const tool: IndividualToolCallDisplay = {
      ...pendingBatch[0],
      args: {},
      status: ToolCallStatus.Success,
      resultDisplay: 'alpha\nbeta\ngamma',
      autoApproval: {
        id: 'one',
        source: 'policy',
        result: 'approved',
        stages: [],
      },
    };
    const { lastFrame, unmount } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={[tool]}
        contentWidth={CONTENT_WIDTH}
        isFocused
        isPending={false}
        availableTerminalHeight={3}
      />,
      false,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('alpha');
    expect(frame).toContain('beta');
    expect(frame).toContain('gamma');
    expect(frame).not.toContain('Auto · approved');
    expect(frame).not.toContain('lines hidden');
    expect(frameLines(frame)).toBe(4);
    unmount();
  });

  it('reserves Auto rows for a hidden reviewing snapshot until its delay elapses', async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      const tools = pendingBatch.slice(0, 5).map((tool, index) => ({
        ...tool,
        resultDisplay:
          index < 4 ? 'result line\n'.repeat(40).trimEnd() : undefined,
        autoApproval: {
          id: tool.callId,
          source: 'classifier' as const,
          result: 'reviewing' as const,
          stages: [
            {
              stage: 'fast' as const,
              model: 'fast-model',
              status: 'running' as const,
              startedAt: now,
            },
          ],
        },
      }));
      const { lastFrame, unmount } = renderWithArgsSetting(
        <ToolGroupMessage
          groupId={1}
          toolCalls={tools}
          contentWidth={CONTENT_WIDTH}
          isFocused
          isPending
          availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
        />,
        false,
      );
      const before = lastFrame() ?? '';
      expect(before).not.toContain('Auto');
      expect(frameLines(before)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
      await vi.advanceTimersByTimeAsync(autoApprovalReviewDelayMs);
      await vi.waitFor(() =>
        expect(lastFrame()?.match(/Auto · reviewing/g)).toHaveLength(5),
      );
      const after = lastFrame() ?? '';
      expect(frameLines(after)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
      expect(frameLines(after)).toBe(frameLines(before) + 5);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [6, 0, true, 'Edit'],
    [4, 2, true, 'Edit'],
    [5, 4, false, 'Edit'],
    [5, 3, false, 'Shell'],
  ] as const)(
    'fits %i parallel calls with Auto rows and %i results (args: %s, tool: %s)',
    (size, results, showArgs, name) => {
      const tools = pendingBatch
        .slice(0, size)
        .map<IndividualToolCallDisplay>((tool, index) => ({
          ...tool,
          name,
          status:
            index < results ? ToolCallStatus.Success : ToolCallStatus.Executing,
          resultDisplay:
            index < results ? 'result line\n'.repeat(40).trimEnd() : undefined,
          autoApproval: {
            id: tool.callId,
            source: 'policy',
            result: 'approved',
            stages: [],
          },
        }));
      const { lastFrame } = renderWithArgsSetting(
        <ToolGroupMessage
          groupId={1}
          toolCalls={tools}
          contentWidth={CONTENT_WIDTH}
          isFocused
          isPending
          availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
        />,
        showArgs,
      );
      const frame = lastFrame() ?? '';
      expect(frame.match(/Auto · approved/g)).toHaveLength(size);
      if (showArgs)
        expect(frame.match(/chars \(ctrl\+o\)/g)).toHaveLength(size);
      if (results) expect(frame).toContain('result line');
      expect(frameLines(frame)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
    },
  );

  it('keeps a pending batch inside the terminal height with the setting on', () => {
    const { lastFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      true,
    );
    const frame = lastFrame() ?? '';

    // The rows are actually there — this is a bound, not a regression to the
    // compact view. If the args row were dropped the next assertion would pass
    // vacuously.
    expect(frame).toContain('old_string');
    expect(frame).toContain('chars (ctrl+o)');
    // Each tool costs its header plus at most TOOL_ARGS_INLINE_MAX_LINES rows.
    expect(frameLines(frame)).toBeLessThanOrEqual(AVAILABLE_TERMINAL_HEIGHT);
  });

  it('is not taller than the same batch with the setting off, by more than the args rows', () => {
    const { lastFrame: offFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      false,
    );
    const { lastFrame: onFrame } = renderWithArgsSetting(
      <ToolGroupMessage
        groupId={1}
        toolCalls={pendingBatch}
        contentWidth={CONTENT_WIDTH}
        isFocused={true}
        isPending={true}
        availableTerminalHeight={AVAILABLE_TERMINAL_HEIGHT}
      />,
      true,
    );

    const off = frameLines(offFrame() ?? '');
    const on = frameLines(onFrame() ?? '');
    // 2 rows per call, no more: the growth is bounded by the line cap rather
    // than by how long the payload happens to be.
    expect(on - off).toBeLessThanOrEqual(2 * pendingBatch.length);
  });
});
