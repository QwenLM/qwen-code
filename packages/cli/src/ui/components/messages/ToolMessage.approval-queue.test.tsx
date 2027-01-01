/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import type { AgentResultDisplay, Config } from '@qwen-code/qwen-code-core';
import { withProviders } from '../../../test-utils/render.js';
import { StreamingContext } from '../../contexts/StreamingContext.js';
import { StreamingState, ToolCallStatus } from '../../types.js';
import { ToolMessage } from './ToolMessage.js';

const config = {
  isTrustedFolder: () => true,
  getIdeMode: () => false,
} as unknown as Config;

function prompt(label: string, callId: string, key?: string) {
  const resultDisplay: AgentResultDisplay = {
    type: 'task_execution',
    subagentName: 'helper',
    taskDescription: 'delegate',
    taskPrompt: 'Do the task',
    status: 'running',
    pendingConfirmationCallId: callId,
    pendingConfirmationKey: key,
    pendingConfirmation: {
      type: 'exec',
      title: 'Confirm',
      command: `preview ${label}`,
      rootCommand: 'preview',
      onConfirm: vi.fn(),
    },
  };
  return withProviders(
    <StreamingContext.Provider value={StreamingState.WaitingForConfirmation}>
      <ToolMessage
        callId="agent"
        name="agent"
        description="delegate"
        status={ToolCallStatus.Executing}
        resultDisplay={resultDisplay}
        confirmationDetails={undefined}
        contentWidth={80}
        config={config}
        isFocused
        forceShowResult
      />
    </StreamingContext.Provider>,
  );
}

it.each([
  ['different call IDs', 'first', 'second', undefined, undefined],
  ['shared call ID', 'shared', 'shared', 'first-key', 'second-key'],
] as const)(
  'starts the next queued approval at its first option (%s)',
  async (_, firstCall, secondCall, firstKey, secondKey) => {
    const { stdin, lastFrame, rerender } = render(
      prompt('first', firstCall, firstKey),
    );
    await vi.waitFor(() => expect(lastFrame()).toMatch(/› 1\. Yes/));
    stdin.write('\x1b[A');
    await vi.waitFor(() => expect(lastFrame()).toMatch(/› \d\. No/));

    rerender(prompt('first', firstCall, firstKey));
    expect(lastFrame()).toMatch(/› \d\. No/);

    rerender(prompt('second', secondCall, secondKey));
    await vi.waitFor(() => expect(lastFrame()).toContain('preview second'));
    expect(lastFrame()).toMatch(/› 1\. Yes/);
  },
);
