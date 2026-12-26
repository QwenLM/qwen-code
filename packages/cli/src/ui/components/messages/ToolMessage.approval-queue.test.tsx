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

function prompt(callId: string) {
  const resultDisplay: AgentResultDisplay = {
    type: 'task_execution',
    subagentName: 'helper',
    taskDescription: 'delegate',
    taskPrompt: 'Do the task',
    status: 'running',
    pendingConfirmationCallId: callId,
    pendingConfirmation: {
      type: 'exec',
      title: 'Confirm',
      command: `touch ${callId}`,
      rootCommand: 'touch',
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

it('starts the next queued approval of a subagent at its first option', async () => {
  const { stdin, lastFrame, rerender } = render(prompt('first'));
  await vi.waitFor(() => expect(lastFrame()).toMatch(/› 1\. Yes/));
  stdin.write('\x1b[A');
  await vi.waitFor(() => expect(lastFrame()).toMatch(/› \d\. No/));

  rerender(prompt('first'));
  expect(lastFrame()).toMatch(/› \d\. No/);

  rerender(prompt('second'));
  await vi.waitFor(() => expect(lastFrame()).toContain('touch second'));
  expect(lastFrame()).toMatch(/› 1\. Yes/);
});
