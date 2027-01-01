// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { act } from 'react';
import { describe, expect, it } from 'vitest';
import type { DaemonSessionTaskWithWorkflowStatus } from '@qwen-code/sdk/daemon';
import {
  flush,
  mockSessionActions,
  mockWorkspace,
  renderApp,
  testState,
} from './test/app-fixture';

describe('App background status and task-cancel wiring', () => {
  it('passes mainPromptIdle only when the prompt and streaming are idle and routes onCancelTask to cancelTask', async () => {
    const { rerender } = renderApp();
    await flush();
    expect(testState.latestTaskChipsMainPromptIdle).toBe(true);
    const onCancelTask = testState.latestTaskChipsOnCancelTask;
    expect(onCancelTask).not.toBeNull();

    const task: DaemonSessionTaskWithWorkflowStatus = {
      kind: 'shell',
      id: 'bg_watch',
      label: 'gh-pr-watch',
      description: 'Watch PR #20454 CI',
      command: 'node ~/.qwen/scripts/gh-pr-watch.mjs 20454',
      cwd: '/tmp/repo',
      status: 'running',
      startTime: 10_000,
      runtimeMs: 0,
    };
    mockSessionActions.cancelTask.mockClear();
    mockWorkspace.client.sessionTaskCancel.mockClear();
    await act(async () => {
      await onCancelTask!(task);
    });
    expect(mockSessionActions.cancelTask).toHaveBeenCalledWith(
      'bg_watch',
      'shell',
    );
    expect(mockWorkspace.client.sessionTaskCancel).toHaveBeenCalledWith(
      'bg_watch',
      'shell',
    );

    testState.sessionHasActivePrompt = true;
    rerender({});
    await flush();
    expect(testState.latestTaskChipsMainPromptIdle).toBe(false);

    testState.sessionHasActivePrompt = false;
    testState.streamingState = 'responding';
    rerender({});
    await flush();
    expect(testState.latestTaskChipsMainPromptIdle).toBe(false);
  });
});
