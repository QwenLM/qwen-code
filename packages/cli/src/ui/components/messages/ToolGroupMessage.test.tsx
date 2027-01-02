/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { describe, it, expect, vi } from 'vitest';
import { Text } from 'ink';
import type React from 'react';
import { ToolGroupMessage } from './ToolGroupMessage.js';
import { ToolMessage } from './ToolMessage.js';
import type { IndividualToolCallDisplay } from '../../types.js';
import { ToolCallStatus } from '../../types.js';
import type {
  AgentResultDisplay,
  Config,
  ToolCallConfirmationDetails,
} from '@qwen-code/qwen-code-core';
import { TOOL_STATUS } from '../../constants.js';
import { ConfigContext } from '../../contexts/ConfigContext.js';
import { SettingsContext } from '../../contexts/SettingsContext.js';
import type { LoadedSettings } from '../../../config/settings.js';
// Global compact mode was removed (#5666); type-based tool rendering no longer
// consumes a compact-mode context.

// Mock child components to isolate ToolGroupMessage behavior
// Spread the real module so non-component exports (TOOL_ARGS_INLINE_MAX_LINES,
// which ToolGroupMessage reserves height with) keep their real values — a
// hand-written literal here would let the two drift apart silently.
vi.mock('./ToolMessage.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./ToolMessage.js')>()),
  ToolMessage: vi.fn(
    ({
      callId,
      name,
      description,
      status,
      emphasis,
      resultDisplay,
      isFocused,
      forceShowResult,
      showToolCallArgs,
    }: {
      callId: string;
      name: string;
      description: string;
      status: ToolCallStatus;
      emphasis: string;
      resultDisplay?: unknown;
      isFocused?: boolean;
      forceShowResult?: boolean;
      showToolCallArgs?: boolean;
    }) => {
      // Use the same constants as the real component
      const statusSymbolMap: Record<ToolCallStatus, string> = {
        [ToolCallStatus.Success]: TOOL_STATUS.SUCCESS,
        [ToolCallStatus.Pending]: TOOL_STATUS.PENDING,
        [ToolCallStatus.Executing]: TOOL_STATUS.EXECUTING,
        [ToolCallStatus.Confirming]: TOOL_STATUS.CONFIRMING,
        [ToolCallStatus.Canceled]: TOOL_STATUS.CANCELED,
        [ToolCallStatus.Error]: TOOL_STATUS.ERROR,
      };
      const statusSymbol = statusSymbolMap[status] || '?';
      if (
        resultDisplay &&
        typeof resultDisplay === 'object' &&
        (resultDisplay as { type?: string }).type === 'task_execution'
      ) {
        // `forceShowResult` is the gate that lets `SubagentScrollbackSummary`
        // render in compact mode — surfaced in the mock so tests can
        // assert it was passed for terminal subagent tools.
        return (
          <Text>
            MockSubagent[{callId}]: focused={String(isFocused)} force=
            {String(Boolean(forceShowResult))}
          </Text>
        );
      }

      return (
        <Text>
          MockTool[{callId}]: {statusSymbol} {name} - {description} ({emphasis})
          {forceShowResult ? ' [forceShow]' : ''}
          {showToolCallArgs ? ' [args]' : ''}
        </Text>
      );
    },
  ),
}));

vi.mock('./ToolConfirmationMessage.js', () => ({
  ToolConfirmationMessage: function MockToolConfirmationMessage({
    confirmationDetails,
  }: {
    confirmationDetails: ToolCallConfirmationDetails;
  }) {
    const displayText =
      confirmationDetails?.type === 'info'
        ? (confirmationDetails as { prompt: string }).prompt
        : confirmationDetails?.title || 'confirm';
    return <Text>MockConfirmation: {displayText}</Text>;
  },
}));

describe('<ToolGroupMessage />', () => {
  const mockConfig: Config = {} as Config;

  const createToolCall = (
    overrides: Partial<IndividualToolCallDisplay> = {},
  ): IndividualToolCallDisplay => ({
    callId: 'tool-123',
    name: 'test-tool',
    description: 'A tool for testing',
    resultDisplay: 'Test result',
    status: ToolCallStatus.Success,
    confirmationDetails: undefined,
    renderOutputAsMarkdown: false,
    ...overrides,
  });

  const baseProps = {
    groupId: 1,
    contentWidth: 80,
    isFocused: true,
  };

  // Helper to wrap component with required providers
  const renderWithProviders = (component: React.ReactElement) =>
    render(
      <ConfigContext.Provider value={mockConfig}>
        {component}
      </ConfigContext.Provider>,
    );

  const renderWithToolCallArgs = (component: React.ReactElement) =>
    render(
      <SettingsContext.Provider
        value={
          {
            merged: { ui: { showToolCallArgs: true } },
          } as LoadedSettings
        }
      >
        <ConfigContext.Provider value={mockConfig}>
          {component}
        </ConfigContext.Provider>
      </SettingsContext.Provider>,
    );

  describe('ui.showToolCallArgs', () => {
    const readBatch = [
      createToolCall({
        callId: 'r1',
        name: 'ReadFile',
        description: 'a.ts',
        args: { absolute_path: 'a.ts' },
      }),
      createToolCall({
        callId: 'r2',
        name: 'ReadFile',
        description: 'b.ts',
        args: { absolute_path: 'b.ts' },
      }),
      createToolCall({
        callId: 'g1',
        name: 'Grep',
        description: 'pattern',
        args: { pattern: 'pattern' },
      }),
    ];

    it('keeps the compact partition summary when the setting is off', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={readBatch} />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('read 2 files');
      expect(frame).not.toContain('MockTool');
    });

    it('renders every collapsible tool individually when the setting is on', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[r2]');
      expect(frame).toContain('MockTool[g1]');
      expect(frame).not.toContain('read 2 files');
    });

    it('forwards showToolCallArgs down to each ToolMessage', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      expect(lastFrame() ?? '').toContain('[args]');
    });

    it('does not force result output open (that stays Ctrl+O)', () => {
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={readBatch}
        />,
      );
      expect(lastFrame() ?? '').not.toContain('[forceShow]');
    });

    it('keeps the compact partition when no tool carries args (daemon path)', () => {
      // Daemon-built groups never carry args across the boundary. Expanding
      // them would give a noisier transcript and zero args rows, reading as
      // "these tools were called with no arguments".
      const daemonShaped = readBatch.map(({ args: _args, ...rest }) => rest);
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage {...baseProps} toolCalls={daemonShaped} />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('read 2 files');
      expect(frame).not.toContain('MockTool');
    });

    it('treats an empty args object as nothing to render', () => {
      const emptyArgs = readBatch.map((t) => ({ ...t, args: {} }));
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage {...baseProps} toolCalls={emptyArgs} />,
      );
      expect(lastFrame() ?? '').toContain('read 2 files');
    });

    it('expands a memory-only group instead of collapsing to the badge', () => {
      // "Wrote 1 memory" would hide the very parameters the setting exists to
      // surface.
      const memoryOps = [
        createToolCall({
          callId: 'm1',
          name: 'WriteFile',
          description: 'QWEN.md',
          args: { file_path: 'QWEN.md', content: 'remember this' },
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithToolCallArgs(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={120}
          toolCalls={memoryOps}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockTool[m1]');
      expect(frame).not.toContain('Wrote 1 memory');
    });

    it('keeps the memory badge when the setting is off', () => {
      const memoryOps = [
        createToolCall({
          callId: 'm1',
          name: 'WriteFile',
          description: 'QWEN.md',
          args: { file_path: 'QWEN.md' },
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={memoryOps}
          memoryWriteCount={1}
        />,
      );
      expect(lastFrame() ?? '').toContain('Wrote 1 memory');
    });

    it('keeps the dense panel for a pure parallel-agent group', () => {
      // The deliberate carve-out: ToolGroupMessage documents that rendering
      // running agents inline while LiveAgentPanel also lists them overflows
      // the viewport and triggers ink's clear-screen scroll-snap loop (#5798).
      // The setting must not reach that gate — this pins the exemption so a
      // later "make it consistent" edit cannot silently reintroduce the bug.
      const agent = (name: string): AgentResultDisplay => ({
        type: 'task_execution',
        subagentName: name,
        taskDescription: `${name} task`,
        taskPrompt: `Run ${name}`,
        status: 'completed',
        toolCalls: [],
      });
      const agents = [
        createToolCall({
          callId: 'agent-1',
          name: 'agent',
          status: ToolCallStatus.Success,
          args: { prompt: 'review the diff' },
          resultDisplay: agent('reviewer'),
        }),
        createToolCall({
          callId: 'agent-2',
          name: 'agent',
          status: ToolCallStatus.Success,
          args: { prompt: 'plan the work' },
          resultDisplay: agent('planner'),
        }),
      ];
      // InlineParallelAgentsDisplay reads the registry off config; the bare
      // `{}` mockConfig would make `getBackgroundTaskRegistry` throw, ink
      // would swallow it, and the frame would be empty — which a negative
      // assertion alone would pass vacuously. Mirrors `registryConfig` below.
      const registryConfig = {
        getBackgroundTaskRegistry: () => ({ get: () => undefined }),
      } as unknown as Config;
      const { lastFrame } = render(
        <SettingsContext.Provider
          value={
            { merged: { ui: { showToolCallArgs: true } } } as LoadedSettings
          }
        >
          <ConfigContext.Provider value={registryConfig}>
            <ToolGroupMessage
              {...baseProps}
              contentWidth={120}
              toolCalls={agents}
              isPending={false}
            />
          </ConfigContext.Provider>
        </SettingsContext.Provider>,
      );
      const frame = lastFrame() ?? '';
      // Positive first: the dense panel really rendered (an empty frame would
      // satisfy the negation below on its own).
      expect(frame).toContain('Parallel agents');
      // And not per-agent ToolMessages. Ctrl+O (fullDetail) is the documented
      // way to expand these — covered by its own test above.
      expect(frame).not.toContain('MockSubagent[agent-1]');
    });

    it('renders without a SettingsProvider (defaults to off)', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={readBatch} />,
      );
      expect(lastFrame() ?? '').toContain('read 2 files');
    });
  });

  describe('Golden Snapshots', () => {
    it('renders single successful tool call', () => {
      const toolCalls = [createToolCall()];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders multiple tool calls with different statuses', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'successful-tool',
          description: 'This tool succeeded',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'pending-tool',
          description: 'This tool is pending',
          status: ToolCallStatus.Pending,
        }),
        createToolCall({
          callId: 'tool-3',
          name: 'error-tool',
          description: 'This tool failed',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders non-collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({ callId: 'tool-1', name: 'first-tool' }),
        createToolCall({ callId: 'tool-2', name: 'second-tool' }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={100}
          toolCalls={toolCalls}
        />,
      );
      const frame = lastFrame() ?? '';
      // Non-collapsible tools (unknown → 'other') render individually
      expect(frame).toContain('MockTool[tool-1]');
      expect(frame).toContain('MockTool[tool-2]');
    });

    it('renders a one-line summary without tool arguments or results', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          name: 'exec',
          description: 'const source = "many lines";',
          resultDisplay: 'large tool output',
        }),
      ];

      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          hideDetails
          expandHint="click to expand"
        />,
      );

      const frame = lastFrame() ?? '';
      expect(frame).toContain('exec');
      expect(frame).toContain('click to expand');
      expect(frame).not.toContain('const source');
      expect(frame).not.toContain('large tool output');
      expect(ToolMessage).not.toHaveBeenCalled();
      expect(frame.split('\n')).toHaveLength(1);
    });

    it('renders collapsible tools as summary via CompactToolGroupDisplay', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({ callId: 'r2', name: 'ReadFile', description: 'b.ts' }),
        createToolCall({ callId: 'g1', name: 'Grep', description: 'pattern' }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // CATEGORY_ORDER: search first (capitalized), then read (lowercased)
      expect(frame).toContain('Searched 1 pattern');
      expect(frame).toContain('read 2 files');
      expect(frame).not.toContain('MockTool');
    });

    it('renders image-bearing collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'image-read',
          name: 'ReadFile',
          description: 'chart.png',
          images: [{ data: 'aW1hZ2U=', mimeType: 'image/png' }],
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      expect(lastFrame()).toContain('MockTool[image-read]');
    });

    it('renders an overflow-only collapsible tool individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'overflow-read',
          name: 'ReadFile',
          description: 'many charts',
          omittedImageCount: 2,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      expect(lastFrame()).toContain('MockTool[overflow-read]');
    });

    it('renders mixed group with summary + individual tools', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({
          callId: 's1',
          name: 'Shell',
          description: 'npm test',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // Collapsible → summary line
      expect(frame).toContain('Read a.ts');
      // Non-collapsible → individual ToolMessage
      expect(frame).toContain('MockTool[s1]');
    });

    it.each([
      { statuses: [ToolCallStatus.Success], preview: true },
      { statuses: [ToolCallStatus.Pending], preview: false },
      { statuses: [ToolCallStatus.Executing], preview: false },
      { statuses: [ToolCallStatus.Canceled], preview: false },
      {
        statuses: [ToolCallStatus.Canceled, ToolCallStatus.Pending],
        preview: false,
      },
    ])(
      'checks sibling shell statuses $statuses before previewing read paths',
      ({ statuses, preview }) => {
        const reads = ['a.ts', 'b.ts', 'very-long-file-name-here.ts'].map(
          (file) =>
            createToolCall({
              callId: file,
              name: 'ReadFile',
              description: `src/${file}`,
            }),
        );
        const shells = statuses.map((status, index) =>
          createToolCall({ callId: `sh-${index}`, name: 'Shell', status }),
        );
        const { lastFrame } = renderWithProviders(
          <ToolGroupMessage {...baseProps} toolCalls={[...reads, ...shells]} />,
        );
        const frame = lastFrame() ?? '';
        expect(frame).toContain('Read 3 files');
        expect(frame.includes('src/')).toBe(preview);
        for (const shell of shells)
          expect(frame).toContain(`MockTool[${shell.callId}]`);
      },
    );

    it('waits for the pending group to commit before previewing finished reads', () => {
      const reads = ['a.ts', 'b.ts'].map((description) =>
        createToolCall({ name: 'ReadFile', callId: description, description }),
      );
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={reads} isPending />,
      );
      expect(lastFrame()).toContain('Read 2 files');
      expect(lastFrame()).not.toContain('a.ts');
    });

    it('forceExpandAll bypasses partition when group has error', () => {
      const toolCalls = [
        createToolCall({ callId: 'r1', name: 'ReadFile', description: 'a.ts' }),
        createToolCall({
          callId: 'e1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // All tools render individually — no summary line
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[e1]');
      expect(frame).not.toContain('Read a.ts');
    });

    it('forceExpandAll passes forceShowResult to Success siblings in error group', () => {
      const toolCalls = [
        createToolCall({
          callId: 'ok1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'err1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Error,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // forceShowResult is per-tool: only the errored tool gets it
      expect(frame).toContain('MockTool[ok1]');
      expect(frame).toContain('MockTool[err1]');
      // Only the Error tool has [forceShow]
      const forceShowCount = (frame.match(/\[forceShow\]/g) || []).length;
      expect(forceShowCount).toBe(1);
    });

    it('canceled collapsible tool renders individually (not absorbed into summary)', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Canceled,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      const frame = lastFrame() ?? '';
      // Successful ReadFile → summary line
      expect(frame).toContain('Read a.ts');
      // Canceled ReadFile → individual ToolMessage (partial output visible)
      expect(frame).toContain('MockTool[r2]');
    });

    it('mixed group with memory counts renders memory badge', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'config.yaml',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 's1',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 2 memories');
      // Collapsible tool still summarized
      expect(frame).toContain('Read config.yaml');
      // Non-collapsible tool rendered individually
      expect(frame).toContain('MockTool[s1]');
    });

    it('all-collapsible group with memory counts renders memory badge', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Read 2 files');
      expect(frame).toContain('Recalled 1 memory');
    });

    it('renders tool call awaiting confirmation', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-confirm',
          name: 'confirmation-tool',
          description: 'This tool needs confirmation',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm Tool Execution',
            prompt: 'Are you sure you want to proceed?',
            onConfirm: vi.fn(),
          },
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders shell command', () => {
      const toolCalls = [
        createToolCall({
          callId: 'shell-1',
          name: 'run_shell_command',
          description: 'Execute shell command',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders mixed tool calls including shell command', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'read_file',
          description: 'Read a file',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'run_shell_command',
          description: 'Run command',
          status: ToolCallStatus.Executing,
        }),
        createToolCall({
          callId: 'tool-3',
          name: 'write_file',
          description: 'Write to file',
          status: ToolCallStatus.Pending,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders with limited terminal height', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'tool-with-result',
          description: 'Tool with output',
          resultDisplay:
            'This is a long result that might need height constraints',
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'another-tool',
          description: 'Another tool',
          resultDisplay: 'More output here',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders when not focused', () => {
      const toolCalls = [createToolCall()];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isFocused={false}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders with narrow terminal width', () => {
      const toolCalls = [
        createToolCall({
          name: 'very-long-tool-name-that-might-wrap',
          description:
            'This is a very long description that might cause wrapping issues',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          contentWidth={40}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('renders empty tool calls array', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={[]} />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });
  });

  describe('Memory-only group', () => {
    it('renders read/write counts for completed memory-only groups', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
        createToolCall({
          callId: 'm3',
          name: 'SaveMemory',
          isMemoryOp: 'write',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 2 memories');
      expect(frame).toContain('Wrote 1 memory');
    });

    it('renders singular form for single memory op', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
          memoryWriteCount={0}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Recalled 1 memory');
      expect(frame).not.toContain('Wrote');
    });
  });

  // Full-detail mode must NOT be short-circuited by the
  // memory-only / pure-parallel-agent early returns (which run before the
  // forceExpandAll computation). Each tool must render in full.
  describe('fullDetail bypasses compact early returns', () => {
    it('renders memory ops individually (not the "Recalled N" badge) when fullDetail', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          description: 'recall project goals',
          isMemoryOp: 'read',
          resultDisplay: 'remembered: ship the transcript view',
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          description: 'recall constraints',
          isMemoryOp: 'read',
          resultDisplay: 'remembered: keep main view clean',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={2}
          fullDetail
        />,
      );
      const frame = lastFrame() ?? '';
      // The compact "Recalled N" badge must NOT short-circuit fullDetail:
      // each memory op renders as its own ToolMessage with forceShowResult.
      // (ToolMessage is mocked in this suite as `MockTool[id]…[forceShow]`.)
      expect(frame).not.toContain('Recalled 2 memories');
      expect(frame).toContain('MockTool[m1]');
      expect(frame).toContain('MockTool[m2]');
      expect(frame).toContain('[forceShow]');
    });

    it('renders a pure parallel-agent group as individual ToolMessages (not the dense panel) when fullDetail', () => {
      const completedAgent = (name: string): AgentResultDisplay => ({
        type: 'task_execution',
        subagentName: name,
        taskDescription: `${name} task`,
        taskPrompt: `Run ${name}`,
        status: 'completed',
        toolCalls: [
          {
            callId: `${name}-read-1`,
            name: 'read_file',
            status: 'success',
            description: 'Read file',
          },
        ],
      });
      const toolCalls = [
        createToolCall({
          callId: 'agent-1',
          name: 'agent',
          status: ToolCallStatus.Success,
          resultDisplay: completedAgent('reviewer'),
        }),
        createToolCall({
          callId: 'agent-2',
          name: 'agent',
          status: ToolCallStatus.Success,
          resultDisplay: completedAgent('planner'),
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isPending={false}
          fullDetail
        />,
      );
      const frame = lastFrame() ?? '';
      // fullDetail must bypass isPureParallelAgentGroup → each agent gets its
      // own full ToolMessage (mocked as MockSubagent[id]) instead of the dense
      // InlineParallelAgentsDisplay panel.
      expect(frame).toContain('MockSubagent[agent-1]');
      expect(frame).toContain('MockSubagent[agent-2]');
    });

    it('lifts per-tool height truncation when fullDetail (no availableTerminalHeight passed to ToolMessage)', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'shell-1',
          name: 'run_shell_command',
          description: 'echo hi',
          status: ToolCallStatus.Success,
          resultDisplay: 'a result with content',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
          fullDetail
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-1');
      expect(call).toBeDefined();
      // fullDetail forces the height override to undefined so the tool output
      // renders untruncated, even though availableTerminalHeight=10 was given.
      expect(call?.[0].availableTerminalHeight).toBeUndefined();
      expect(call?.[0].forceShowResult).toBe(true);
    });

    it('still truncates per-tool height when not fullDetail', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'shell-2',
          name: 'run_shell_command',
          description: 'echo hi',
          status: ToolCallStatus.Success,
          resultDisplay: 'a result with content',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={10}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-2');
      expect(call?.[0].availableTerminalHeight).toBeTypeOf('number');
    });

    it('forwards fullDetail and detailedDisplay to each ToolMessage (§4.9)', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
          resultDisplay: 'Read 1 file',
        }),
      ];
      // detailedDisplay is set on the display item by the scheduler/resume path.
      (toolCalls[0] as { detailedDisplay?: string }).detailedDisplay =
        'full a.ts contents';
      renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} fullDetail />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'read-1');
      expect(call?.[0].fullDetail).toBe(true);
      expect((call?.[0] as { detailedDisplay?: string }).detailedDisplay).toBe(
        'full a.ts contents',
      );
    });

    it('passes fullDetail=false to ToolMessage in the normal (non-transcript) path', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'edit-1',
          name: 'Edit',
          description: 'a.ts',
          status: ToolCallStatus.Success,
          resultDisplay: 'edited',
        }),
      ];
      renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'edit-1');
      expect(call?.[0].fullDetail).toBe(false);
    });
  });

  describe('isUserInitiated', () => {
    it('user-initiated group renders all collapsible tools individually', () => {
      const toolCalls = [
        createToolCall({
          callId: 'r1',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'r2',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Success,
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          isUserInitiated={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // All tools render individually, no summary line
      expect(frame).toContain('MockTool[r1]');
      expect(frame).toContain('MockTool[r2]');
      expect(frame).not.toContain('Read 2 files');
    });
  });

  describe('Memory-only group with error', () => {
    it('memory-only group with errored tool falls through to expanded path', () => {
      const toolCalls = [
        createToolCall({
          callId: 'm1',
          name: 'SaveMemory',
          isMemoryOp: 'read',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'm2',
          name: 'SaveMemory',
          isMemoryOp: 'write',
          status: ToolCallStatus.Error,
          resultDisplay: 'Memory write failed',
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          memoryReadCount={1}
          memoryWriteCount={1}
        />,
      );
      const frame = lastFrame() ?? '';
      // Should NOT show compact memory badge — error forces expanded path
      expect(frame).toContain('MockTool[m1]');
      expect(frame).toContain('MockTool[m2]');
    });
  });

  describe('SubAgent focus', () => {
    // Helper to build a running SubAgent result display
    const createRunningSubagentDisplay = (
      name: string,
    ): AgentResultDisplay => ({
      type: 'task_execution',
      subagentName: name,
      taskDescription: `${name} task`,
      taskPrompt: `Run ${name}`,
      status: 'running',
      toolCalls: [
        {
          callId: `${name}-read-1`,
          name: 'read_file',
          status: 'success',
          description: 'Read file',
        },
      ],
    });

    // Helper to build a completed SubAgent result display
    const createCompletedSubagentDisplay = (
      name: string,
    ): AgentResultDisplay => ({
      type: 'task_execution',
      subagentName: name,
      taskDescription: `${name} task`,
      taskPrompt: `Run ${name}`,
      status: 'completed',
      toolCalls: [
        {
          callId: `${name}-read-1`,
          name: 'read_file',
          status: 'success',
          description: 'Read file',
        },
      ],
    });

    it('keeps a normal running subagent focused so Ctrl+E can expand it', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('reviewer'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=true');
    });

    it('does not focus a running subagent when the parent group is not focused', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          isFocused={false}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('reviewer'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=false');
    });

    it('gives focus to only the first running subagent when multiple are running', () => {
      // A non-agent sibling prevents isPureParallelAgentGroup from
      // routing the group to InlineParallelAgentsDisplay, so the
      // expanded path (and its focus routing) is exercised.
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-1',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('first'),
            }),
            createToolCall({
              callId: 'agent-2',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('second'),
            }),
            createToolCall({
              callId: 'read-sibling',
              name: 'read_file',
              description: 'read helper.ts',
              status: ToolCallStatus.Success,
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-1]: focused=true');
      expect(lastFrame()).toContain('MockSubagent[agent-2]: focused=false');
    });

    it('pending confirmation wins over running fallback', () => {
      const pendingDisplay: AgentResultDisplay = {
        ...createRunningSubagentDisplay('pending-agent'),
        pendingConfirmation: {
          type: 'info',
          title: 'Approve?',
          prompt: 'Allow this action?',
          onConfirm: vi.fn(),
        },
      };

      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-running',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('runner'),
            }),
            createToolCall({
              callId: 'agent-pending',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: pendingDisplay,
            }),
          ]}
        />,
      );

      // The subagent with pending confirmation gets focus, not the first running one
      expect(lastFrame()).toContain(
        'MockSubagent[agent-running]: focused=false',
      );
      expect(lastFrame()).toContain(
        'MockSubagent[agent-pending]: focused=true',
      );
    });

    it('direct tool-level confirmation blocks all subagent shortcut focus', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'tool-confirm',
              name: 'write_file',
              status: ToolCallStatus.Confirming,
              confirmationDetails: {
                type: 'info',
                title: 'Write file?',
                prompt: 'Allow write?',
                onConfirm: vi.fn(),
              },
            }),
            createToolCall({
              callId: 'agent-running',
              name: 'agent',
              status: ToolCallStatus.Executing,
              resultDisplay: createRunningSubagentDisplay('runner'),
            }),
          ]}
        />,
      );

      // Direct tool confirmation active → subagent gets no shortcut focus
      expect(lastFrame()).toContain(
        'MockSubagent[agent-running]: focused=false',
      );
    });

    it('completed subagent does not receive focus', () => {
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[
            createToolCall({
              callId: 'agent-done',
              name: 'agent',
              status: ToolCallStatus.Success,
              resultDisplay: createCompletedSubagentDisplay('finished'),
            }),
          ]}
        />,
      );

      expect(lastFrame()).toContain('MockSubagent[agent-done]: focused=false');
    });
  });

  describe('Height Calculation', () => {
    it('calculates available height correctly with multiple tools with results', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          status: ToolCallStatus.Executing,
          resultDisplay: 'Result 1',
        }),
        createToolCall({
          callId: 'tool-2',
          resultDisplay: 'Result 2',
        }),
        createToolCall({
          callId: 'tool-3',
          resultDisplay: '', // No result
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={20}
        />,
      );
      expect(lastFrame()).toMatchSnapshot();
    });

    it('reserves one compact summary row before sizing tool results', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-long',
          name: 'ReadFile',
          description:
            'packages/cli/src/ui/components/messages/CompactToolGroupDisplay.tsx',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'shell-result',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
          resultDisplay: 'shell output',
        }),
      ];

      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          contentWidth={30}
          toolCalls={toolCalls}
          availableTerminalHeight={12}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-result');
      expect(call?.[0].availableTerminalHeight).toBe(10);
    });

    it('keeps an active compact hint inside the summary row', () => {
      vi.mocked(ToolMessage).mockClear();
      const toolCalls = [
        createToolCall({
          callId: 'read-complete',
          name: 'ReadFile',
          description: 'a.ts',
          status: ToolCallStatus.Success,
        }),
        createToolCall({
          callId: 'read-pending',
          name: 'ReadFile',
          description: 'b.ts',
          status: ToolCallStatus.Pending,
        }),
        createToolCall({
          callId: 'shell-result',
          name: 'Shell',
          description: 'npm test',
          status: ToolCallStatus.Success,
          resultDisplay: 'shell output',
        }),
      ];

      renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={toolCalls}
          availableTerminalHeight={12}
        />,
      );

      const call = vi
        .mocked(ToolMessage)
        .mock.calls.find((c) => c[0].callId === 'shell-result');
      // One summary row and one inter-tool gap leave ten result rows.
      expect(call?.[0].availableTerminalHeight).toBe(10);
    });
  });

  describe('Confirmation Handling', () => {
    it('shows confirmation dialog for first confirming tool only', () => {
      const toolCalls = [
        createToolCall({
          callId: 'tool-1',
          name: 'first-confirm',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm First Tool',
            prompt: 'Confirm first tool',
            onConfirm: vi.fn(),
          },
        }),
        createToolCall({
          callId: 'tool-2',
          name: 'second-confirm',
          status: ToolCallStatus.Confirming,
          confirmationDetails: {
            type: 'info',
            title: 'Confirm Second Tool',
            prompt: 'Confirm second tool',
            onConfirm: vi.fn(),
          },
        }),
      ];
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage {...baseProps} toolCalls={toolCalls} />,
      );
      // Should only show confirmation for the first tool
      expect(lastFrame()).toMatchSnapshot();
    });
  });

  describe('Compact mode + terminal subagent expansion', () => {
    // Helper that wraps the group with `compactMode: true` so the
    // `showCompact` branch is exercised. Verifies the safety net that
    // forces the group to expand when it carries a committed terminal
    // subagent — without it, `CompactToolGroupDisplay` would skip the
    // ToolMessage path and `SubagentScrollbackSummary` would never
    // surface in scrollback. The committed-summary handoff promised
    // by the LiveAgentPanel design depends on this.
    const renderCompact = (component: React.ReactElement) =>
      render(
        <ConfigContext.Provider value={mockConfig}>
          {component}
        </ConfigContext.Provider>,
      );

    const subagentCall = (
      status: 'running' | 'completed' | 'failed' | 'cancelled',
    ): IndividualToolCallDisplay =>
      createToolCall({
        callId: `task-${status}`,
        name: 'task',
        description: 'Delegate task to subagent',
        status:
          status === 'running'
            ? ToolCallStatus.Executing
            : status === 'completed'
              ? ToolCallStatus.Success
              : ToolCallStatus.Error,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'researcher',
          taskDescription: 'investigate the change',
          taskPrompt: 'investigate',
          status,
        } as AgentResultDisplay,
      });

    it('compact mode: committed group with completed subagent forces expand', () => {
      // isPending=false (committed) + completed subagent → expand,
      // routing through ToolMessage so the scrollback summary lands
      // in the persistent record.
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      const frame = lastFrame() ?? '';
      // The MockToolMessage's `MockSubagent[task-completed]` sentinel
      // proves we routed through the expanded path; absence would
      // mean CompactToolGroupDisplay swallowed the call.
      expect(frame).toContain('MockSubagent[task-completed]');
    });

    it('compact mode: live group with running subagent stays compact', () => {
      // isPending=true (live) → panel below the composer owns the
      // row; staying compact keeps scrollback quiet until the parent
      // turn commits.
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running')]}
          isPending={true}
        />,
      );
      // Compact path renders the group header / count, NOT the
      // expanded MockToolMessage sentinel.
      expect(lastFrame() ?? '').not.toContain('MockSubagent[task-running]');
    });

    it('compact mode: live group with completed subagent force-expands so the summary bridges the panel-snapshot drop', () => {
      // The subagent terminated mid-turn while the parent is still
      // running. After #3921 swapped the order in
      // `unregisterForeground` (delete-then-emit), the panel snapshot
      // has already evicted the row by the time we render — so if the
      // group stayed compact, the user would see NOTHING for the run
      // until the parent commits. Force-expand here so
      // `SubagentScrollbackSummary` lands inline immediately and
      // bridges the gap. Mirrors `SubagentExecutionRenderer`'s
      // ungated terminal-summary path and
      // `mergeCompactToolGroups.isForceExpandGroup`'s no-isPending-gate
      // committed-history rule.
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={true}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('live phase (non-compact): running subagent tool entry is hidden — panel owns the row', () => {
      // Without this filter the user sees the same subagent twice —
      // once as the parent tool group's `task` row, once as the
      // `LiveAgentPanel` row beneath the composer. Hide the inline
      // entry while `isPending=true` so the panel is the single
      // source of truth for in-flight subagents.
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running')]}
          isPending={true}
        />,
      );
      // Pure-subagent group with everything panel-owned → entire
      // group is hidden so an empty bordered container doesn't
      // float above the panel.
      expect(lastFrame() ?? '').toBe('');
    });

    it('live phase (non-compact): mixed group still renders sibling tools', () => {
      // Only the subagent entry is hidden in live phase — sibling
      // tools (Read / Edit / Bash) keep rendering normally so the
      // parent's tool stream stays continuous.
      const sibling = createToolCall({
        callId: 'read-1',
        name: 'read_file',
        description: 'read config.yaml',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // Sibling shown — read_file maps to 'other' (non-collapsible),
      // renders individually via ToolMessage.
      expect(frame).toContain('read config.yaml');
      // Subagent hidden — panel owns the live row.
      expect(frame).not.toContain('MockSubagent[task-running]');
    });

    it('live phase (non-compact): subagent with pending approval still renders', () => {
      // The focus-routed approval banner / queued marker is the
      // only inline surface that lets users answer the prompt
      // without opening the dialog, so the entry must NOT be
      // hidden when the subagent is awaiting confirmation.
      const pending = createToolCall({
        callId: 'task-pending',
        name: 'task',
        description: 'Delegate task to subagent',
        status: ToolCallStatus.Executing,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'researcher',
          taskDescription: 'investigate the change',
          taskPrompt: 'investigate',
          status: 'running',
          pendingConfirmation: { type: 'info', title: 't', prompt: 'p' },
        } as AgentResultDisplay,
      });
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[pending]}
          isPending={true}
        />,
      );
      // Subagent entry rendered (banner / marker fires inside
      // ToolMessage); panel sits below as ambient progress.
      expect(lastFrame() ?? '').toContain('MockSubagent[task-pending]');
    });

    it('live phase (non-compact): TERMINAL subagent renders inline (panel snapshot already dropped)', () => {
      // Post-#3921 swap-order, `unregisterForeground` removes the
      // foreground entry from the panel snapshot the moment the
      // subagent finishes. If the inline path also stayed hidden in
      // the live phase, the user would see nothing for the run
      // until the parent commits — `SubagentScrollbackSummary` has
      // to bridge that gap. Live-phase hide applies only to
      // running / paused / background entries.
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={true}
        />,
      );
      // Terminal entry rendered → MockSubagent sentinel from the
      // ToolMessage mock; if the entry were still hidden the frame
      // would be empty.
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('committed phase (non-compact): subagent tool entry comes back for the audit trail', () => {
      // Once the parent turn commits the panel evicts the row and
      // the inline entry returns so SubagentScrollbackSummary lands
      // inside the parent's tool group as a permanent record.
      const { lastFrame } = renderWithProviders(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-completed]');
    });

    it('terminal subagent tool receives forceShowResult so the summary renders in compact mode', () => {
      // Force-expanding the group is necessary but not sufficient —
      // `ToolMessage`'s own compact-mode gate
      // (`!compactMode || forceShowResult`) would otherwise drop the
      // result block, so the inner SubagentScrollbackSummary never
      // gets a chance to render. ToolGroupMessage must propagate
      // `forceShowResult=true` for terminal subagent tools.
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed')]}
          isPending={false}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockSubagent[task-completed]');
      expect(frame).toContain('force=true');
    });

    it('compact mode: committed group with failed subagent forces expand', () => {
      // Same as the completed case — the scrollback summary needs to
      // land for failed / cancelled foreground subagents too so the
      // user has a permanent record of the run's outcome.
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('failed')]}
          isPending={false}
        />,
      );
      expect(lastFrame() ?? '').toContain('MockSubagent[task-failed]');
    });

    it('compact mode: live mixed group with terminal subagent + sibling force-expands and renders both', () => {
      // Terminal subagent (drops from the panel snapshot the moment
      // it finishes) + sibling tool, in live + compact. The group
      // must force-expand so `SubagentScrollbackSummary` lands inline
      // for the subagent, while the sibling continues to render
      // through the normal ToolMessage path. Without this, the
      // sibling alone would have appeared in `CompactToolGroupDisplay`
      // and the subagent's outcome would have stayed invisible until
      // parent commit.
      const sibling = createToolCall({
        callId: 'edit-1',
        name: 'edit_file',
        description: 'apply diff to handler.ts',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('completed'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('MockSubagent[task-completed]');
      expect(frame).toContain('MockTool[edit-1]');
    });

    it('compact mode: live mixed group filters panel-owned subagent out of count + active tool', () => {
      // Regression: in compact mode, the per-tool live-phase filter
      // used to live inside the expanded `.map()`, which `showCompact`
      // returned BEFORE. So a mixed live group (running subagent +
      // sibling tool) sent the unfiltered list to
      // `CompactToolGroupDisplay`, where the running subagent could
      // (a) inflate the count to N (`× N` suffix), and (b) win
      // `getActiveTool` (Executing beats sibling's Success / Pending),
      // overriding the header with the subagent's name. The fix
      // derives `inlineToolCalls` ONCE before any compact decision so
      // both the count and the active-tool selection see only what
      // will actually render inline.
      const sibling = createToolCall({
        callId: 'read-1',
        name: 'read_file',
        description: 'read config.yaml',
        status: ToolCallStatus.Success,
      });
      const { lastFrame } = renderCompact(
        <ToolGroupMessage
          {...baseProps}
          toolCalls={[subagentCall('running'), sibling]}
          isPending={true}
        />,
      );
      const frame = lastFrame() ?? '';
      // Sibling is the only inline survivor — read_file maps to 'other'
      // (non-collapsible), renders individually via ToolMessage.
      expect(frame).toContain('read config.yaml');
      expect(frame).not.toMatch(/× 2/);
      expect(frame).not.toContain('Delegate task to subagent');
    });
  });

  describe('Pure parallel agent group: LiveAgentPanel hand-off (dedup)', () => {
    // Regression for the non-VP scroll snap-back (#5798): during the live
    // phase the pure-parallel inline panel used the UNFILTERED toolCalls,
    // so running subagents were rendered inline AND in LiveAgentPanel below
    // the composer. Two full rosters inflate the non-`<Static>` live frame
    // past the terminal height, at which point ink clears the whole screen
    // (incl. scrollback) on every repaint. The branch now routes through the
    // same `inlineToolCalls` hand-off as every other group.
    // InlineParallelAgentsDisplay reads the registry off config; give it a
    // real stub (the bare `{}` mockConfig would make `getBackgroundTaskRegistry`
    // throw). Empty registry → rows fall back to the tool-result data.
    const registryConfig = {
      getBackgroundTaskRegistry: () => ({ get: () => undefined }),
    } as unknown as Config;
    const renderParallel = (component: React.ReactElement) =>
      render(
        <ConfigContext.Provider value={registryConfig}>
          {component}
        </ConfigContext.Provider>,
      );

    const parallelAgent = (
      callId: string,
      taskDescription: string,
      status: AgentResultDisplay['status'],
    ): IndividualToolCallDisplay =>
      createToolCall({
        callId,
        name: 'task',
        description: taskDescription,
        status:
          status === 'running'
            ? ToolCallStatus.Executing
            : status === 'completed'
              ? ToolCallStatus.Success
              : ToolCallStatus.Error,
        resultDisplay: {
          type: 'task_execution',
          subagentName: 'reviewer',
          taskDescription,
          taskPrompt: 'review',
          status,
        } as AgentResultDisplay,
      });

    it('live phase: an all-running parallel group renders nothing inline (panel owns the roster)', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          toolCalls={[
            parallelAgent('a1', 'RUNALPHA', 'running'),
            parallelAgent('a2', 'RUNBETA', 'running'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      // No duplicate inline roster: header absent, neither running agent shown.
      expect(frame).not.toContain('Parallel agents');
      expect(frame).not.toContain('RUNALPHA');
      expect(frame).not.toContain('RUNBETA');
    });

    it('live phase: a mixed group shows only terminal agents inline, hides panel-owned running ones, keeps the full total', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          toolCalls={[
            parallelAgent('a1', 'DONEONE', 'completed'),
            parallelAgent('a2', 'RUNTWO', 'running'),
            parallelAgent('a3', 'RUNTHREE', 'running'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Parallel agents');
      // The completed agent surfaces inline (en route to scrollback).
      expect(frame).toContain('DONEONE');
      // Running agents are owned by the panel — NOT duplicated inline.
      expect(frame).not.toContain('RUNTWO');
      expect(frame).not.toContain('RUNTHREE');
      // Header total stays honest (3 agents, 1 done) even though 1 row renders.
      expect(frame).toContain('1/3 done');
    });

    it('committed phase: renders every agent inline (the persistent record)', () => {
      const { lastFrame } = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={false}
          toolCalls={[
            parallelAgent('a1', 'COMMITA', 'completed'),
            parallelAgent('a2', 'COMMITB', 'completed'),
          ]}
        />,
      );
      const frame = lastFrame() ?? '';
      expect(frame).toContain('Parallel agents');
      expect(frame).toContain('COMMITA');
      expect(frame).toContain('COMMITB');
      expect(frame).toContain('2/2 done');
    });

    it('forwards the height cap only in the live phase (committed phase = no cap)', () => {
      // The InlineParallelAgentsDisplay height backstop guards ONLY the live,
      // non-`<Static>` frame. ToolGroupMessage forwards
      // `isPending ? availableTerminalHeight : undefined`, so a tight budget
      // windows the live phase but never the committed scrollback record (where
      // MainContent passes staticAreaMaxItemHeight >= 100). Without the
      // conditional, completed agents would be permanently hidden behind a
      // static "+N more" in scrollback. The contrast pins that load-bearing
      // conditional — a regression that always forwards (or always drops) the
      // budget breaks exactly one of these two assertions.
      const manyCompleted = Array.from({ length: 8 }, (_, i) =>
        parallelAgent(`cap-${i}`, `CAPAGENT${i}`, 'completed'),
      );

      // Live phase + tight budget → windowing kicks in, overflow indicator shows.
      const live = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={true}
          availableTerminalHeight={5}
          toolCalls={manyCompleted}
        />,
      );
      expect(live.lastFrame() ?? '').toContain('more agent');

      // Committed phase, SAME tight budget → cap suppressed, every agent renders.
      const committed = renderParallel(
        <ToolGroupMessage
          {...baseProps}
          isPending={false}
          availableTerminalHeight={5}
          toolCalls={manyCompleted}
        />,
      );
      const committedFrame = committed.lastFrame() ?? '';
      expect(committedFrame).not.toContain('more agent');
      expect(committedFrame).toContain('CAPAGENT0');
      expect(committedFrame).toContain('CAPAGENT7');
      expect(committedFrame).toContain('8/8 done');
    });
  });
});
