/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import {
  MockTool,
  MOCK_TOOL_GET_CONFIRMATION_DETAILS,
  MOCK_TOOL_GET_DEFAULT_PERMISSION,
} from '../test-utils/mock-tool.js';
import { Kind, ToolConfirmationOutcome } from '../tools/tools.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { CoreToolScheduler, type ToolCall } from './coreToolScheduler.js';
import {
  clearTurnTimingsForTesting,
  finishTurnTiming,
  startTurnTiming,
} from './turn-timing-tracker.js';

describe('CoreToolScheduler turn critical-path wiring', () => {
  afterEach(() => {
    clearTurnTimingsForTesting();
    vi.restoreAllMocks();
  });

  it('wires beginBatch, execution start milestone, and completeBatch before onAllToolCallsComplete', async () => {
    const promptId = 'scheduler-wiring-turn-1';
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.YOLO,
      disableAllHooks: true,
      interactive: false,
      usageStatisticsEnabled: false,
    });
    const registry = new ToolRegistry(config);
    registry.registerTool(
      new MockTool({
        name: 'timed_mock_tool',
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 45));
          return {
            llmContent: 'done',
            returnDisplay: 'done',
          };
        },
      }),
    );
    config.getToolRegistry = () => registry;

    const tracker = startTurnTiming(promptId);
    expect(tracker).toBeDefined();

    let snapshotAtCompletionCallback: ReturnType<typeof finishTurnTiming>;
    const onAllToolCallsComplete = vi.fn(async () => {
      // Simulates TUI/CLI finalizing the turn inside onAllToolCallsComplete:
      // the tool batch must already be committed so the report is complete
      // (not incomplete with unattributed_tool_batch) and carries toolsMs > 0.
      snapshotAtCompletionCallback = finishTurnTiming(promptId, 'ok', {
        expectedOwner: tracker,
      });
    });

    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
      onAllToolCallsComplete,
    });

    await scheduler.schedule(
      [
        {
          callId: 'call-timed-1',
          name: 'timed_mock_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        },
      ],
      new AbortController().signal,
    );

    expect(onAllToolCallsComplete).toHaveBeenCalledTimes(1);
    expect(snapshotAtCompletionCallback).toBeDefined();
    expect(snapshotAtCompletionCallback?.milestones.firstToolStartMs).toEqual(
      expect.any(Number),
    );
    expect(snapshotAtCompletionCallback?.report.status).toBe('complete');
    if (snapshotAtCompletionCallback?.report.status === 'complete') {
      expect(
        snapshotAtCompletionCallback.report.durations.toolsMs,
      ).toBeGreaterThanOrEqual(25);
      expect(
        snapshotAtCompletionCallback.report.durations.durationMs,
      ).toBeGreaterThanOrEqual(
        snapshotAtCompletionCallback.report.durations.toolsMs,
      );
    }
  });

  it('preserves userWait across sequential sub-batch re-entry after human approval in real CoreToolScheduler', async () => {
    const promptId = 'scheduler-reentry-approval-1';
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.DEFAULT,
      disableAllHooks: true,
      interactive: true,
      usageStatisticsEnabled: false,
    });
    const registry = new ToolRegistry(config);
    registry.registerTool(
      new MockTool({
        name: 'unsafe_ask_tool',
        kind: Kind.Edit,
        getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
        getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 35));
          return { llmContent: 'a-done', returnDisplay: 'a-done' };
        },
      }),
    );
    registry.registerTool(
      new MockTool({
        name: 'unsafe_allow_tool',
        kind: Kind.Edit,
        getDefaultPermission: async () => 'allow',
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 35));
          return { llmContent: 'c-done', returnDisplay: 'c-done' };
        },
      }),
    );
    config.getToolRegistry = () => registry;

    const tracker = startTurnTiming(promptId);
    expect(tracker).toBeDefined();

    let approved = false;
    let completionResolve!: () => void;
    const completionDone = new Promise<void>((resolve) => {
      completionResolve = resolve;
    });
    let finalSnapshot: ReturnType<typeof finishTurnTiming>;

    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
      onToolCallsUpdate: (calls: ToolCall[]) => {
        if (approved) return;
        const waiting = calls.find(
          (call) =>
            call.request.callId === 'call-unsafe-a' &&
            call.status === 'awaiting_approval',
        );
        if (waiting && waiting.status === 'awaiting_approval') {
          approved = true;
          setTimeout(() => {
            void waiting.confirmationDetails.onConfirm(
              ToolConfirmationOutcome.ProceedOnce,
            );
          }, 70);
        }
      },
      onAllToolCallsComplete: async () => {
        finalSnapshot = finishTurnTiming(promptId, 'ok', {
          expectedOwner: tracker,
        });
        completionResolve();
      },
    });

    await scheduler.schedule(
      [
        {
          callId: 'call-unsafe-a',
          name: 'unsafe_ask_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        },
        {
          callId: 'call-unsafe-c',
          name: 'unsafe_allow_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        },
      ],
      new AbortController().signal,
    );

    await completionDone;
    expect(approved).toBe(true);
    expect(finalSnapshot?.report.status).toBe('complete');
    if (finalSnapshot?.report.status === 'complete') {
      // A's ~70ms approval wait must remain attributed to userWaitMs even
      // though C finishes later on re-entry into attemptExecutionOfScheduledCalls.
      expect(finalSnapshot.report.durations.userWaitMs).toBeGreaterThanOrEqual(
        50,
      );
      expect(finalSnapshot.report.durations.toolsMs).toBeGreaterThanOrEqual(50);
    }
  });
});
