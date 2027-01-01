/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { ToolConfirmationOutcome } from '../tools/tools.js';
import { runSideQuery } from '../utils/sideQuery.js';
import { CoreToolScheduler, type ToolCall } from './coreToolScheduler.js';

vi.mock('../utils/sideQuery.js', () => ({ runSideQuery: vi.fn() }));

it.each([
  ToolConfirmationOutcome.ProceedOnce,
  // A client can return a stale Auto option after the session enters Plan.
  ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
])(
  'resets denial counters after a web search fallback and keeps Plan active (%s)',
  async (outcome) => {
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.AUTO,
      interactive: true,
      disableAllHooks: true,
      chatRecording: false,
      usageStatisticsEnabled: false,
    });
    config.setPlanMode(true, ApprovalMode.AUTO);
    vi.spyOn(config.getLlmClient(), 'getHistoryTail').mockReturnValue([]);
    const registry = new ToolRegistry(config);
    const execute = vi
      .fn()
      .mockResolvedValue({ llmContent: 'ok', returnDisplay: 'ok' });
    registry.registerTool(
      new MockTool({
        name: ToolNames.WEB_SEARCH,
        getDefaultPermission: async () => 'ask',
        getConfirmationDetails: async () => ({
          type: 'info',
          title: 'Search',
          prompt: 'docs',
          onConfirm: vi.fn(),
        }),
        execute,
      }),
    );
    config.getToolRegistry = () => registry;
    vi.mocked(runSideQuery).mockRejectedValueOnce(
      new Error('classifier unavailable'),
    );
    const onAllToolCallsComplete = vi.fn();
    let current: ToolCall | undefined;
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete,
      onToolCallsUpdate: ([call]) => {
        if (call) current = call;
      },
      getPreferredEditor: () => 'vscode',
      onEditorClose: vi.fn(),
    });

    await scheduler.schedule(
      [
        {
          callId: 'web',
          name: ToolNames.WEB_SEARCH,
          args: { query: 'docs' },
          isClientInitiated: false,
          prompt_id: 'prompt-web',
        },
      ],
      new AbortController().signal,
    );
    const details = await vi.waitFor(() => {
      if (current?.status !== 'awaiting_approval')
        throw new Error(`Expected approval, received ${current?.status}`);
      return current.confirmationDetails;
    });
    expect(execute).not.toHaveBeenCalled();
    expect(config.getAutoModeDenialState().consecutiveUnavailable).toBe(1);
    expect(details.autoModeFallback).toMatchObject({
      reason: 'classifier_unavailable',
      inPlan: true,
    });
    expect(details.autoModeFallback?.message).not.toContain('Default');
    await details.onConfirm(outcome);
    await vi.waitFor(() =>
      expect(onAllToolCallsComplete).toHaveBeenCalledOnce(),
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(config.getApprovalMode()).toBe(ApprovalMode.PLAN);
    expect(config.getPlanExecutionMode()).toBe(ApprovalMode.AUTO);
    expect(config.getAutoModeDenialState()).toMatchObject({
      consecutiveUnavailable: 0,
      totalUnavailable: 1,
    });
  },
);
