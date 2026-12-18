/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/config.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { CoreToolScheduler } from './coreToolScheduler.js';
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
});
