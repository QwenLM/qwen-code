/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Box, getFrameController, type ReadonlyFrame } from 'ink';
import type { Config } from '@qwen-code/qwen-code-core';
import { LoadedSettings } from '../../config/settings.js';
import { renderWithProviders, withProviders } from '../../test-utils/render.js';
import { VirtualViewportContext } from '../contexts/VirtualViewportContext.js';
import { ToolDetailsExpandedProvider } from '../contexts/ToolDetailsExpandedContext.js';
import {
  ContextMenuProvider,
  useContextMenu,
} from '../context-menu/ContextMenuContext.js';
import { useMouseEvents } from '../hooks/useMouseEvents.js';
import { hyperlinkAtCell } from '../utils/hyperlink-at.js';
import type { MouseEvent } from '../utils/mouse.js';
import {
  layoutRowForEvent,
  measureElementPosition,
} from '../utils/measure-element-position.js';
import { StreamingContext } from '../contexts/StreamingContext.js';
import { StreamingState, ToolCallStatus } from '../types.js';
import { toggleInSet } from '../utils/toggle-in-set.js';
import { MULTI_CLICK_MS } from '../selection/use-text-selection.js';
import {
  getScreenBuffer,
  type ScreenBuffer,
} from '../selection/screen-buffer.js';
import {
  CollapsibleToolGroupMessage,
  HistoryItemDisplay,
} from './HistoryItemDisplay.js';
import { ToolGroupMessage } from './messages/ToolGroupMessage.js';

const { toolGroupMountSpy } = vi.hoisted(() => ({
  toolGroupMountSpy: vi.fn(),
}));

vi.mock('../hooks/useMouseEvents.js', () => ({
  useMouseEvents: vi.fn(),
}));

vi.mock('../utils/measure-element-position.js', () => ({
  layoutRowForEvent: vi.fn(),
  measureElementPosition: vi.fn(),
}));

vi.mock('../selection/screen-buffer.js', () => ({
  getScreenBuffer: vi.fn(),
}));

vi.mock('../utils/hyperlink-at.js', () => ({
  hyperlinkAtCell: vi.fn(),
}));

vi.mock('./messages/ToolGroupMessage.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('./messages/ToolGroupMessage.js')>();
  const react = await import('react');
  return {
    ...actual,
    ToolGroupMessage: (
      props: React.ComponentProps<typeof actual.ToolGroupMessage>,
    ) => {
      react.useEffect(() => {
        toolGroupMountSpy();
      }, []);
      return react.createElement(actual.ToolGroupMessage, props);
    },
  };
});

const emptySettingsFile = {
  path: '',
  settings: {},
  originalSettings: {},
};

const collapsedSettings = new LoadedSettings(
  emptySettingsFile,
  emptySettingsFile,
  {
    path: '',
    settings: { ui: { showToolCallDetails: false, useTerminalBuffer: true } },
    originalSettings: {},
  },
  emptySettingsFile,
  true,
  new Set(),
);

const tool = {
  callId: 'exec-1',
  name: 'exec',
  description: 'const veryLongSource = true;',
  resultDisplay: 'very long result',
  status: ToolCallStatus.Success,
  confirmationDetails: undefined,
};

const mouseEvent = (
  name: MouseEvent['name'],
  col: number,
  row = 1,
  button: MouseEvent['button'] = 'left',
): MouseEvent => ({
  name,
  col,
  row,
  shift: false,
  meta: false,
  ctrl: false,
  button,
});

function renderCollapsedTool(viewport = true, tools = [tool]) {
  const view = renderWithProviders(
    <StreamingContext.Provider value={StreamingState.Responding}>
      <VirtualViewportContext.Provider value={viewport}>
        <Box width={100}>
          <CollapsibleToolGroupMessage
            toolCalls={tools}
            groupId={1}
            contentWidth={96}
            isPending={false}
          />
        </Box>
      </VirtualViewportContext.Provider>
    </StreamingContext.Provider>,
    { settings: collapsedSettings, config: {} as Config },
  );
  return {
    ...view,
    handler: vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0],
  };
}

describe('<CollapsibleToolGroupMessage />', () => {
  beforeEach(() => {
    toolGroupMountSpy.mockClear();
    vi.mocked(useMouseEvents).mockClear();
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 1,
    });
    vi.mocked(layoutRowForEvent).mockImplementation((_node, row) => row - 1);
    vi.mocked(hyperlinkAtCell).mockReset().mockReturnValue(undefined);
    vi.mocked(getScreenBuffer).mockReset().mockReturnValue(undefined);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('opens successful commands as compact call rows with full output still reachable', () => {
    vi.useFakeTimers();
    const calls = [1, 2].map((index) => ({
      ...tool,
      callId: `shell-${index}`,
      name: 'Shell',
      description: `printf command_${index}`,
      resultDisplay: `RAW_SHELL_OUTPUT_${index}`,
    }));
    const { handler, lastFrame } = renderCollapsedTool(true, calls);
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    expect(lastFrame()).toContain('Ran printf command_1');
    expect(lastFrame()).toContain('Ran printf command_2');
    expect(lastFrame()).toContain('ctrl+o for details');
    expect(lastFrame()).not.toContain('RAW_SHELL_OUTPUT');

    vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 3,
    });
    const [expandedHandler] = vi.mocked(useMouseEvents).mock.calls.at(-1)!;
    act(() => {
      expandedHandler(mouseEvent('left-press', 5, 2));
      expandedHandler(mouseEvent('left-release', 5, 2));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });
    expect(lastFrame()).toContain('click to collapse');

    const detailed = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={calls}
        groupId={1}
        contentWidth={96}
        fullDetail
      />,
      { settings: collapsedSettings, config: {} as Config },
    );
    expect(detailed.lastFrame()).toContain('RAW_SHELL_OUTPUT_1');
    expect(detailed.lastFrame()).toContain('RAW_SHELL_OUTPUT_2');

    act(() => {
      expandedHandler(mouseEvent('left-press', 5));
      expandedHandler(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });
    expect(lastFrame()).toContain('click to expand');
    expect(lastFrame()).not.toContain('Ran printf');
  });

  it.each([ToolCallStatus.Error, ToolCallStatus.Canceled])(
    'keeps %s output visible outside the compact directory',
    (status) => {
      const { lastFrame } = renderWithProviders(
        <CollapsibleToolGroupMessage
          toolCalls={[{ ...tool, status }]}
          groupId={1}
          contentWidth={96}
        />,
        { settings: collapsedSettings, config: {} as Config },
      );
      expect(lastFrame()).toContain('very long result');
      expect(lastFrame()).not.toContain('click to expand');
    },
  );

  it.each([
    { statuses: [ToolCallStatus.Success], summary: 'Read 1 file' },
    {
      statuses: [ToolCallStatus.Success, ToolCallStatus.Success],
      summary: 'Read 2 files',
    },
    {
      statuses: [ToolCallStatus.Success, ToolCallStatus.Executing],
      summary: 'Reading 2 files…',
    },
  ])(
    'keeps paths out of "$summary" beside a canceled command',
    ({ statuses, summary }) => {
      const reads = statuses.map((status, index) => ({
        ...tool,
        status,
        callId: `read-${index}`,
        name: 'ReadFile',
        description: `src/private-${index}.ts`,
      }));
      const { lastFrame } = renderCollapsedTool(true, [
        ...reads,
        { ...tool, name: 'Shell', status: ToolCallStatus.Canceled },
      ]);
      const frame = lastFrame();
      expect(frame).toContain('very long result');
      expect(frame).toContain(summary);
      expect(frame).not.toMatch(/src\/|private-/);
    },
  );

  it('renders the underlying hidden-details row', () => {
    const { lastFrame } = renderWithProviders(
      <ToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        hideDetails
        expandHint="click to expand"
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('exec');
  });

  it('hides arguments and results in one-line mode', () => {
    const { lastFrame } = renderCollapsedTool();
    const frame = lastFrame() ?? '';

    expect(frame).toContain('exec');
    expect(frame).toContain('click to expand');
    expect(frame).not.toContain('veryLongSource');
    expect(frame).not.toContain('very long result');
    expect(frame.split('\n')).toHaveLength(1);
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: true,
    });
  });

  it.each([
    { paths: ['src/a.ts'], summary: 'Read src/a.ts' },
    {
      paths: ['src/a.ts', 'src/b.ts'],
      summary: 'Read 2 files · src/{a.ts, b.ts}',
    },
  ])(
    'reveals "$summary" after expanding a group with an edit',
    ({ paths, summary }) => {
      const { handler, lastFrame } = renderCollapsedTool(true, [
        ...paths.map((description) => ({
          ...tool,
          name: 'ReadFile',
          callId: description,
          description,
        })),
        { ...tool, name: 'Edit', description: 'x.ts' },
      ]);
      expect(lastFrame()).toContain('click to expand');
      expect(lastFrame()).not.toMatch(/src\/|x\.ts/);

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });

      expect(lastFrame()).toContain(summary);
      expect(lastFrame()).not.toContain('Read 1 file');
      expect(lastFrame()).toContain('Edit x.ts');
    },
  );

  it('expands after a complete click', () => {
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  it('collapses after clicking the expanded tool group again', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
      expect(lastFrame()).toContain('very long result');
      vi.advanceTimersByTime(MULTI_CLICK_MS);

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
      });
      expect(lastFrame()).toContain('very long result');
      act(() => {
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      const frame = lastFrame() ?? '';
      expect(frame).toContain('click to expand');
      expect(frame).not.toContain('veryLongSource');
      expect(frame).not.toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves the group expanded when a double-click starts while expanded', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
      vi.advanceTimersByTime(MULTI_CLICK_MS);

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('very long result');
      expect(lastFrame()).not.toContain('click to expand');
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores bare hover motion between double-click presses', () => {
    vi.useFakeTimers();
    const { handler, lastFrame } = renderCollapsedTool();
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      expandedHandler?.(mouseEvent('left-press', 5));
      expandedHandler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(30);
      expandedHandler?.(mouseEvent('move', 6, 1, 'none'));
      expandedHandler?.(mouseEvent('left-press', 6));
      expandedHandler?.(mouseEvent('left-release', 6));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    expect(lastFrame()).toContain('very long result');
    expect(lastFrame()).not.toContain('click to expand');
  });

  it('preserves a pending collapse during bare hover motion', () => {
    vi.useFakeTimers();
    const { handler, lastFrame } = renderCollapsedTool();
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      expandedHandler?.(mouseEvent('left-press', 5));
      expandedHandler?.(mouseEvent('left-release', 5));
      expandedHandler?.(mouseEvent('move', 6, 1, 'none'));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    expect(lastFrame()).toContain('click to expand');
    expect(lastFrame()).not.toContain('very long result');
  });

  it('does not collapse from a click below the expanded header row', () => {
    vi.useFakeTimers();
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 3,
    });

    const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      expandedHandler?.(mouseEvent('left-press', 5, 2));
      expandedHandler?.(mouseEvent('left-release', 5, 2));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    expect(lastFrame()).toContain('very long result');
  });

  it('does not collapse when the click opens a hyperlink', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
      vi.advanceTimersByTime(MULTI_CLICK_MS);
      vi.mocked(hyperlinkAtCell).mockReturnValue('https://example.com');

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles a batch-linked tool group through shared state', () => {
    vi.useFakeTimers();
    try {
      const StatefulBatch = () => {
        const [expandedBatchIds, setExpandedBatchIds] = useState<
          ReadonlySet<string>
        >(() => new Set<string>());
        const toggleBatch = (batchId: string) => {
          setExpandedBatchIds((previous) => toggleInSet(previous, batchId));
        };

        return (
          <ToolDetailsExpandedProvider
            value={{ expandedBatchIds, toggleBatch }}
          >
            <VirtualViewportContext.Provider value={true}>
              <Box width={100}>
                <CollapsibleToolGroupMessage
                  toolCalls={[tool]}
                  groupId={1}
                  contentWidth={96}
                  isPending={false}
                  expansionKey="tool-batch-test-1"
                />
              </Box>
            </VirtualViewportContext.Provider>
          </ToolDetailsExpandedProvider>
        );
      };
      const { lastFrame } = renderWithProviders(<StatefulBatch />, {
        settings: collapsedSettings,
        config: {} as Config,
      });
      const collapsedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];

      act(() => {
        collapsedHandler?.(mouseEvent('left-press', 5));
        collapsedHandler?.(mouseEvent('left-release', 5));
      });
      expect(lastFrame()).toContain('very long result');
      vi.advanceTimersByTime(MULTI_CLICK_MS);

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('click to expand');
      expect(lastFrame()).not.toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a live tool expanded when its history row remounts', () => {
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 1,
    });
    vi.mocked(layoutRowForEvent).mockImplementation((_node, row) => row - 1);
    const toggleBatch = vi.fn();
    vi.mocked(useMouseEvents).mockClear();
    const pending = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{ expandedBatchIds: new Set<string>(), toggleBatch }}
      >
        <VirtualViewportContext.Provider value={true}>
          <HistoryItemDisplay
            item={{
              id: 0,
              type: 'tool_group',
              batchId: 'tool-batch-test-1',
              tools: [tool],
            }}
            terminalWidth={100}
            isPending
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });

    expect(toggleBatch).toHaveBeenCalledWith('tool-batch-test-1');
    pending.unmount();
    vi.mocked(useMouseEvents).mockClear();

    const committed = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{
          expandedBatchIds: new Set(['tool-batch-test-1']),
          toggleBatch,
        }}
      >
        <VirtualViewportContext.Provider value={true}>
          <HistoryItemDisplay
            item={{
              id: 1,
              type: 'tool_group',
              batchId: 'tool-batch-test-1',
              tools: [tool],
            }}
            terminalWidth={100}
            isPending={false}
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(committed.lastFrame()).toContain('very long result');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: true,
    });
  });

  it('does not collapse a live expanded batch', () => {
    vi.useFakeTimers();
    const toggleBatch = vi.fn();
    const { lastFrame } = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{
          expandedBatchIds: new Set(['tool-batch-test-1']),
          toggleBatch,
        }}
      >
        <VirtualViewportContext.Provider value={true}>
          <CollapsibleToolGroupMessage
            toolCalls={[tool]}
            groupId={1}
            contentWidth={96}
            isPending
            expansionKey="tool-batch-test-1"
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });

    expect(toggleBatch).not.toHaveBeenCalled();
    expect(lastFrame()).toContain('very long result');
  });

  it('cancels a batch-linked collapse when the group unmounts', () => {
    vi.useFakeTimers();
    const toggleBatch = vi.fn();
    const view = renderWithProviders(
      <ToolDetailsExpandedProvider
        value={{ expandedBatchIds: new Set(['batch-unmount']), toggleBatch }}
      >
        <VirtualViewportContext.Provider value={true}>
          <CollapsibleToolGroupMessage
            toolCalls={[tool]}
            groupId={1}
            contentWidth={96}
            isPending={false}
            expansionKey="batch-unmount"
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    expect(toggleBatch).not.toHaveBeenCalled();
    act(() => view.unmount());
    act(() => vi.advanceTimersByTime(MULTI_CLICK_MS + 1));
    expect(toggleBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['outside columns', 'left-press', 95, 1, true],
    ['below the group', 'left-press', 5, 8, true],
    ['same group body', 'left-press', 5, 2, false],
    ['context menu', 'right-press', 5, 1, false],
    ['scroll', 'scroll-down', 5, 1, false],
    ['scrollbar drag', 'move', 95, 1, false],
    ['selection drag below the group', 'move', 5, 8, false],
  ] as const)(
    'handles %s after arming a collapse',
    (_label, name, col, row, shouldCollapse) => {
      vi.useFakeTimers();
      const { handler, lastFrame } = renderCollapsedTool();
      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });
      vi.mocked(measureElementPosition).mockReturnValue({
        x: 0,
        y: 0,
        width: 80,
        height: 3,
      });
      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        vi.advanceTimersByTime(30);
        expandedHandler?.(mouseEvent(name, col, row));
        if (name === 'left-press') {
          expandedHandler?.(mouseEvent('left-release', col, row));
        }
        vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
      });
      expect(lastFrame()?.includes('click to expand')).toBe(shouldCollapse);
      expect(lastFrame()?.includes('very long result')).toBe(!shouldCollapse);
    },
  );

  it.each([
    [5, 7, false],
    [7, 8, true],
    [6, 7, false],
    [1, 2, false],
  ] as const)(
    'uses snapped columns for clicks from %i to %i',
    (first, second, shouldCollapse) => {
      vi.useFakeTimers();
      const cells = [...'Read(中文.md)'].flatMap((value) => {
        const cell = {
          type: 'char' as const,
          value,
          fullWidth: /[中文]/u.test(value),
          styles: [],
          selectable: true,
          flowId: 1,
        };
        return cell.fullWidth
          ? [cell, { ...cell, value: '', fullWidth: false }]
          : [cell];
      });
      const frame: ReadonlyFrame = {
        width: cells.length,
        height: 1,
        cells: [cells],
        boundaries: [cells.map(() => null)],
      };
      vi.mocked(getScreenBuffer).mockReturnValue({
        frame,
        dimensions: { width: frame.width, height: frame.height },
      } as ScreenBuffer);
      const { handler, lastFrame } = renderCollapsedTool();
      act(() => {
        handler?.(mouseEvent('left-press', 1));
        handler?.(mouseEvent('left-release', 1));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });
      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', first));
        expandedHandler?.(mouseEvent('left-release', first));
        vi.advanceTimersByTime(30);
        expandedHandler?.(mouseEvent('left-press', second));
        expandedHandler?.(mouseEvent('left-release', second));
        vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
      });
      expect(lastFrame()?.includes('click to expand')).toBe(shouldCollapse);
      expect(lastFrame()?.includes('very long result')).toBe(!shouldCollapse);
    },
  );

  it('breaks the single-click chain on a held move within the same cell', () => {
    vi.useFakeTimers();
    const { handler, lastFrame } = renderCollapsedTool();
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS);
    });
    const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      expandedHandler?.(mouseEvent('left-press', 5));
      expandedHandler?.(mouseEvent('move', 5));
      expandedHandler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(30);
      expandedHandler?.(mouseEvent('left-press', 5));
      expandedHandler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });
    expect(lastFrame()).toContain('click to expand');
  });

  it('disables toggling while a context menu is open', async () => {
    const OpenMenu = () => {
      const { openMenu } = useContextMenu();
      useEffect(() => {
        openMenu([{ id: 'copy', label: 'Copy', onSelect: () => {} }], {
          x: 0,
          y: 0,
        });
      }, [openMenu]);
      return null;
    };

    renderWithProviders(
      <ContextMenuProvider>
        <OpenMenu />
        <VirtualViewportContext.Provider value={true}>
          <CollapsibleToolGroupMessage
            toolCalls={[tool]}
            groupId={1}
            contentWidth={96}
            isPending={false}
          />
        </VirtualViewportContext.Provider>
      </ContextMenuProvider>,
      { settings: collapsedSettings, config: {} as Config },
    );

    await vi.waitFor(() => {
      expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
        isActive: false,
      });
    });
  });

  it('does not expand while selecting text', () => {
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('move', 20));
      handler?.(mouseEvent('left-release', 20));
    });

    expect(lastFrame()).not.toContain('veryLongSource');
    expect(lastFrame()).not.toContain('very long result');
  });

  it('does not collapse an expanded header when a selection survives release', () => {
    vi.useFakeTimers();
    const { handler, lastFrame, stdout } = renderCollapsedTool();
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    const controller = getFrameController(
      stdout as unknown as NodeJS.WriteStream,
    )!;
    const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)![0];
    act(() => {
      expandedHandler(mouseEvent('left-press', 5));
      controller.setSelection({ sx: 4, sy: 0, ex: 12, ey: 0 });
      expandedHandler(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });
    expect(lastFrame()).toContain('very long result');
    act(() => {
      controller.setSelection(null);
      expandedHandler(mouseEvent('left-press', 5));
      expandedHandler(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(MULTI_CLICK_MS + 1);
    });
    expect(lastFrame()).not.toContain('very long result');
    expect(lastFrame()).toContain('click to expand');
  });

  it.each([
    { sx: 4, sy: 0, ex: 12, ey: 0 },
    { sx: 4, sy: 0, ex: 4, ey: 0 },
    { sx: 0, sy: 0, ex: 40, ey: 0 },
  ])(
    'does not expand on a matching release with renderer selection %j',
    (selection) => {
      const { handler, lastFrame, stdout } = renderCollapsedTool();
      const controller = getFrameController(
        stdout as unknown as NodeJS.WriteStream,
      )!;

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        controller.setSelection(selection);
        expect(controller.getSelection()).toEqual(selection);
        handler?.(mouseEvent('left-release', 5));
      });
      expect(lastFrame()).not.toContain('very long result');

      act(() => {
        controller.setSelection(null);
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
      expect(lastFrame()).toContain('very long result');
    },
  );
  it('keeps a multi-click chain while dragging after the second press', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
      vi.advanceTimersByTime(MULTI_CLICK_MS);

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('left-release', 5));
        expandedHandler?.(mouseEvent('left-press', 5));
        expandedHandler?.(mouseEvent('move', 6));
        expandedHandler?.(mouseEvent('left-release', 6));
        expandedHandler?.(mouseEvent('left-press', 6));
        expandedHandler?.(mouseEvent('left-release', 6));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recognizes one-column drift in a multi-click chain', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 6));
        expandedHandler?.(mouseEvent('left-release', 6));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats two-column drift as a new click', () => {
    vi.useFakeTimers();
    try {
      const { handler, lastFrame } = renderCollapsedTool();

      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });

      const expandedHandler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        expandedHandler?.(mouseEvent('left-press', 7));
        expandedHandler?.(mouseEvent('left-release', 7));
        vi.advanceTimersByTime(MULTI_CLICK_MS);
      });

      expect(lastFrame()).toContain('click to expand');
      expect(lastFrame()).not.toContain('very long result');
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a different row as a new click', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.mocked(measureElementPosition).mockReturnValue({
      x: 0,
      y: 0,
      width: 80,
      height: 2,
    });
    // Keep the first click collapsed so the second row remains clickable.
    vi.mocked(hyperlinkAtCell).mockReturnValueOnce('https://example.com');
    const { handler, lastFrame } = renderCollapsedTool();

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
      vi.advanceTimersByTime(30);
      handler?.(mouseEvent('left-press', 5, 2));
      handler?.(mouseEvent('left-release', 5, 2));
    });

    expect(lastFrame()).toContain('very long result');
  });

  it('falls back to Ctrl+O when viewport clicking is unavailable', () => {
    const { lastFrame } = renderCollapsedTool(false);

    expect(lastFrame()).toContain('ctrl+o to expand');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: false,
    });
  });

  it('lets Ctrl+O full detail override the setting', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        isPending={false}
        fullDetail
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  it('keeps one tool group mounted through expand-collapse-expand', () => {
    vi.useFakeTimers();
    const view = renderCollapsedTool();
    const initialMounts = toolGroupMountSpy.mock.calls.length;
    const click = () => {
      const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
      act(() => {
        handler?.(mouseEvent('left-press', 5));
        handler?.(mouseEvent('left-release', 5));
      });
    };

    click();
    expect(view.lastFrame()).toContain('very long result');
    act(() => vi.advanceTimersByTime(MULTI_CLICK_MS + 1));
    click();
    act(() => vi.advanceTimersByTime(MULTI_CLICK_MS + 1));
    expect(view.lastFrame()).toContain('click to expand');
    click();
    expect(view.lastFrame()).toContain('very long result');
    expect(initialMounts).toBeGreaterThan(0);
    expect(toolGroupMountSpy).toHaveBeenCalledTimes(initialMounts);
  });

  it.each([
    'full detail',
    'show tool details',
    'required interaction',
    'pending tool',
    'externally collapsed batch',
    'different batch',
  ])('cancels an armed collapse after switching to %s', (change) => {
    vi.useFakeTimers();
    const toggleBatch = vi.fn();
    const renderGroup = (changed = false) => (
      <ToolDetailsExpandedProvider
        value={{
          expandedBatchIds:
            changed && change === 'externally collapsed batch'
              ? new Set<string>()
              : new Set(['batch-original', 'batch-next']),
          toggleBatch,
        }}
      >
        <VirtualViewportContext.Provider value={true}>
          <CollapsibleToolGroupMessage
            toolCalls={[
              changed && change === 'required interaction'
                ? { ...tool, status: ToolCallStatus.Confirming }
                : tool,
            ]}
            groupId={1}
            contentWidth={96}
            isPending={changed && change === 'pending tool'}
            fullDetail={changed && change === 'full detail'}
            expansionKey={
              changed && change === 'different batch'
                ? 'batch-next'
                : 'batch-original'
            }
          />
        </VirtualViewportContext.Provider>
      </ToolDetailsExpandedProvider>
    );
    const options = { settings: collapsedSettings, config: {} as Config };
    const view = renderWithProviders(renderGroup(), options);
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];
    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    expect(toggleBatch).not.toHaveBeenCalled();

    const settings =
      change === 'show tool details'
        ? new LoadedSettings(
            emptySettingsFile,
            emptySettingsFile,
            {
              path: '',
              settings: {
                ui: { showToolCallDetails: true, useTerminalBuffer: true },
              },
              originalSettings: {},
            },
            emptySettingsFile,
            true,
            new Set(),
          )
        : collapsedSettings;
    view.rerender(withProviders(renderGroup(true), { ...options, settings }));
    // Restoring the old state before the deadline must not revive the click.
    view.rerender(withProviders(renderGroup(), options));
    act(() => vi.advanceTimersByTime(MULTI_CLICK_MS + 1));
    expect(toggleBatch).not.toHaveBeenCalled();
    expect(view.lastFrame()).toContain('very long result');
  });

  it('keeps expanded tool state mounted across full-detail changes', () => {
    const renderGroup = (fullDetail = false) => (
      <VirtualViewportContext.Provider value={true}>
        <Box width={100}>
          <CollapsibleToolGroupMessage
            toolCalls={[tool]}
            groupId={1}
            contentWidth={96}
            isPending={false}
            fullDetail={fullDetail}
          />
        </Box>
      </VirtualViewportContext.Provider>
    );
    const view = renderWithProviders(renderGroup(), {
      settings: collapsedSettings,
      config: {} as Config,
    });
    const handler = vi.mocked(useMouseEvents).mock.calls.at(-1)?.[0];

    act(() => {
      handler?.(mouseEvent('left-press', 5));
      handler?.(mouseEvent('left-release', 5));
    });
    const mountsAfterExpansion = toolGroupMountSpy.mock.calls.length;

    view.rerender(
      withProviders(renderGroup(true), {
        settings: collapsedSettings,
        config: {} as Config,
      }),
    );
    view.rerender(
      withProviders(renderGroup(), {
        settings: collapsedSettings,
        config: {} as Config,
      }),
    );

    expect(mountsAfterExpansion).toBeGreaterThan(0);
    expect(toolGroupMountSpy).toHaveBeenCalledTimes(mountsAfterExpansion);
  });

  it('keeps user-initiated tools expanded', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[tool]}
        groupId={1}
        contentWidth={96}
        isPending={false}
        isUserInitiated
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).toContain('very long result');
  });

  it('keeps approval prompts expanded', () => {
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[{ ...tool, status: ToolCallStatus.Confirming }]}
        groupId={1}
        contentWidth={96}
        isPending
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).toContain('const veryLongSource = true;');
    expect(lastFrame()).not.toContain('click to expand');
  });

  it('keeps a focused interactive shell expanded', () => {
    vi.mocked(useMouseEvents).mockClear();
    const { lastFrame } = renderWithProviders(
      <CollapsibleToolGroupMessage
        toolCalls={[{ ...tool, status: ToolCallStatus.Executing, ptyId: 42 }]}
        groupId={1}
        contentWidth={96}
        isPending
        embeddedShellFocused
        activeShellPtyId={42}
      />,
      { settings: collapsedSettings, config: {} as Config },
    );

    expect(lastFrame()).not.toContain('click to expand');
    expect(vi.mocked(useMouseEvents).mock.calls.at(-1)?.[1]).toMatchObject({
      isActive: false,
    });
  });
});
