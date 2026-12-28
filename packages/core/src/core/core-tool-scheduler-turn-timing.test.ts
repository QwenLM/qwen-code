/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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

  it('attributes cumulative human waits across two and three sequential approval calls without inflating toolsMs', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const runMultiApprovalBatch = async (
      promptId: string,
      approvalDelaysMs: readonly number[],
      execMs: number,
    ) => {
      const config = makeFakeConfig({
        approvalMode: ApprovalMode.DEFAULT,
        disableAllHooks: true,
        interactive: true,
        usageStatisticsEnabled: false,
      });
      const registry = new ToolRegistry(config);
      registry.registerTool(
        new MockTool({
          name: 'unsafe_multi_ask',
          kind: Kind.Edit,
          getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
          getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
          execute: async () => {
            await new Promise((resolve) => setTimeout(resolve, execMs));
            return { llmContent: 'ok', returnDisplay: 'ok' };
          },
        }),
      );
      config.getToolRegistry = () => registry;

      const tracker = startTurnTiming(promptId);
      expect(tracker).toBeDefined();

      const scheduledConfirms = new Set<string>();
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
          for (const call of calls) {
            if (
              call.status !== 'awaiting_approval' ||
              scheduledConfirms.has(call.request.callId)
            ) {
              continue;
            }
            const idx = Number(call.request.callId.split('-').pop());
            scheduledConfirms.add(call.request.callId);
            setTimeout(() => {
              void call.confirmationDetails.onConfirm(
                ToolConfirmationOutcome.ProceedOnce,
              );
            }, approvalDelaysMs[idx]);
          }
        },
        onAllToolCallsComplete: async () => {
          finalSnapshot = finishTurnTiming(promptId, 'ok', {
            expectedOwner: tracker,
          });
          completionResolve();
        },
      });

      const scheduled = scheduler.schedule(
        approvalDelaysMs.map((_, idx) => ({
          callId: `multi-ask-${idx}`,
          name: 'unsafe_multi_ask',
          args: {},
          isClientInitiated: false,
          prompt_id: promptId,
        })),
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([scheduled, completionDone]);
      expect(scheduledConfirms.size).toBe(approvalDelaysMs.length);
      return finalSnapshot;
    };

    // Two sequential unsafe calls approved at 65ms and 135ms (~135ms total human
    // wait, ~60ms total tool execution): userWaitMs must cover both approvals
    // and toolsMs must not absorb the second approval wait.
    const snap2 = await runMultiApprovalBatch(
      'scheduler-multi-approval-2',
      [65, 135],
      30,
    );
    expect(snap2?.report.status).toBe('complete');
    if (snap2?.report.status === 'complete') {
      expect(snap2.report.durations.userWaitMs).toBeGreaterThanOrEqual(110);
      expect(snap2.report.durations.toolsMs).toBeLessThan(115);
      expect(snap2.report.durations.userWaitMs).toBeGreaterThan(
        snap2.report.durations.toolsMs,
      );
    }

    // Three sequential unsafe calls approved at 50/105/165ms (~165ms human wait,
    // ~75ms tool execution).
    const snap3 = await runMultiApprovalBatch(
      'scheduler-multi-approval-3',
      [50, 105, 165],
      25,
    );
    expect(snap3?.report.status).toBe('complete');
    if (snap3?.report.status === 'complete') {
      expect(snap3.report.durations.userWaitMs).toBeGreaterThanOrEqual(135);
      expect(snap3.report.durations.toolsMs).toBeLessThan(135);
      expect(snap3.report.durations.userWaitMs).toBeGreaterThan(
        snap3.report.durations.toolsMs,
      );
    }
  });

  it('preserves userWait when a safe call is scheduled before an awaiting sibling and when a second approval is cancelled', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    // Case 1: [safe, unsafe] — safe transitions to scheduled before unsafe enters
    // awaiting_approval, yet safe is blocked on unsafe's confirmation.
    const promptMixed = 'scheduler-safe-then-unsafe';
    const configMixed = makeFakeConfig({
      approvalMode: ApprovalMode.DEFAULT,
      disableAllHooks: true,
      interactive: true,
      usageStatisticsEnabled: false,
    });
    const registryMixed = new ToolRegistry(configMixed);
    registryMixed.registerTool(
      new MockTool({
        name: 'safe_read_tool',
        kind: Kind.Read,
        getDefaultPermission: async () => 'allow',
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { llmContent: 'read', returnDisplay: 'read' };
        },
      }),
    );
    registryMixed.registerTool(
      new MockTool({
        name: 'unsafe_edit_tool',
        kind: Kind.Edit,
        getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
        getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { llmContent: 'edit', returnDisplay: 'edit' };
        },
      }),
    );
    configMixed.getToolRegistry = () => registryMixed;

    const mixedTracker = startTurnTiming(promptMixed);
    let mixedApproved = false;
    let mixedResolve!: () => void;
    const mixedDone = new Promise<void>((resolve) => {
      mixedResolve = resolve;
    });
    let mixedSnap: ReturnType<typeof finishTurnTiming>;

    const mixedScheduler = new CoreToolScheduler({
      config: configMixed,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
      onToolCallsUpdate: (calls: ToolCall[]) => {
        if (mixedApproved) return;
        const waiting = calls.find(
          (c) =>
            c.request.callId === 'call-unsafe-second' &&
            c.status === 'awaiting_approval',
        );
        if (waiting && waiting.status === 'awaiting_approval') {
          mixedApproved = true;
          setTimeout(() => {
            void waiting.confirmationDetails.onConfirm(
              ToolConfirmationOutcome.ProceedOnce,
            );
          }, 80);
        }
      },
      onAllToolCallsComplete: async () => {
        mixedSnap = finishTurnTiming(promptMixed, 'ok', {
          expectedOwner: mixedTracker,
        });
        mixedResolve();
      },
    });

    const mixedScheduled = mixedScheduler.schedule(
      [
        {
          callId: 'call-safe-first',
          name: 'safe_read_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: promptMixed,
        },
        {
          callId: 'call-unsafe-second',
          name: 'unsafe_edit_tool',
          args: {},
          isClientInitiated: false,
          prompt_id: promptMixed,
        },
      ],
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([mixedScheduled, mixedDone]);
    expect(mixedSnap?.report.status).toBe('complete');
    if (mixedSnap?.report.status === 'complete') {
      expect(mixedSnap.report.durations.userWaitMs).toBeGreaterThanOrEqual(60);
      expect(mixedSnap.report.durations.toolsMs).toBeLessThan(100);
    }

    // Case 2: [unsafe A (approved at 50ms), unsafe B (cancelled at 120ms)] —
    // A's wait while B is pending cancellation stays in userWaitMs.
    const promptCancel = 'scheduler-approve-and-cancel';
    const configCancel = makeFakeConfig({
      approvalMode: ApprovalMode.DEFAULT,
      disableAllHooks: true,
      interactive: true,
      usageStatisticsEnabled: false,
    });
    const registryCancel = new ToolRegistry(configCancel);
    registryCancel.registerTool(
      new MockTool({
        name: 'unsafe_cancel_sibling',
        kind: Kind.Edit,
        getDefaultPermission: MOCK_TOOL_GET_DEFAULT_PERMISSION,
        getConfirmationDetails: MOCK_TOOL_GET_CONFIRMATION_DETAILS,
        execute: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { llmContent: 'ran', returnDisplay: 'ran' };
        },
      }),
    );
    configCancel.getToolRegistry = () => registryCancel;

    const cancelTracker = startTurnTiming(promptCancel);
    const handled = new Set<string>();
    let cancelResolve!: () => void;
    const cancelDone = new Promise<void>((resolve) => {
      cancelResolve = resolve;
    });
    let cancelSnap: ReturnType<typeof finishTurnTiming>;

    const cancelScheduler = new CoreToolScheduler({
      config: configCancel,
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
      onToolCallsUpdate: (calls: ToolCall[]) => {
        for (const call of calls) {
          if (
            call.status !== 'awaiting_approval' ||
            handled.has(call.request.callId)
          ) {
            continue;
          }
          handled.add(call.request.callId);
          if (call.request.callId === 'call-approve-first') {
            setTimeout(() => {
              void call.confirmationDetails.onConfirm(
                ToolConfirmationOutcome.ProceedOnce,
              );
            }, 50);
          } else {
            setTimeout(() => {
              void call.confirmationDetails.onConfirm(
                ToolConfirmationOutcome.Cancel,
              );
            }, 120);
          }
        }
      },
      onAllToolCallsComplete: async () => {
        cancelSnap = finishTurnTiming(promptCancel, 'ok', {
          expectedOwner: cancelTracker,
        });
        cancelResolve();
      },
    });

    const cancelScheduled = cancelScheduler.schedule(
      [
        {
          callId: 'call-approve-first',
          name: 'unsafe_cancel_sibling',
          args: {},
          isClientInitiated: false,
          prompt_id: promptCancel,
        },
        {
          callId: 'call-cancel-second',
          name: 'unsafe_cancel_sibling',
          args: {},
          isClientInitiated: false,
          prompt_id: promptCancel,
        },
      ],
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([cancelScheduled, cancelDone]);
    expect(cancelSnap?.report.status).toBe('complete');
    if (cancelSnap?.report.status === 'complete') {
      expect(cancelSnap.report.durations.userWaitMs).toBeGreaterThanOrEqual(95);
      expect(cancelSnap.report.durations.toolsMs).toBeLessThan(80);
    }
  });
});
