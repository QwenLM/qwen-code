/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../../packages/core/src/config/approval-mode.js';
import { makeFakeConfig } from '../../packages/core/src/test-utils/config.js';
import { ShellExecutionService } from '../../packages/core/src/services/shellExecutionService.js';
import { AutofixCiTool } from '../../packages/core/src/tools/autofix-ci.js';
import { ToolErrorType } from '../../packages/core/src/tools/tool-error.js';
import { ToolNames } from '../../packages/core/src/tools/tool-names.js';
import { ToolConfirmationOutcome } from '../../packages/core/src/tools/tools.js';

afterEach(() => vi.restoreAllMocks());

describe('autofix-ci core AUTO publish hardening', () => {
  it('requires shell allow rules after AUTO fallback auto-confirm, but honors explicit confirmation', async () => {
    const config = makeFakeConfig({ approvalMode: ApprovalMode.AUTO });
    (
      config as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => ({
      hasRelevantRules: () => true,
      evaluate: async (ctx: { toolName?: string }) =>
        ctx.toolName === ToolNames.AUTOFIX_CI ? 'default' : 'ask',
      hasMatchingAskRule: () => false,
      hasMatchingAllowRule: async () => false,
    });
    const launch = vi
      .spyOn(ShellExecutionService, 'executeLaunch')
      .mockImplementation(
        async () =>
          ({
            pid: 1,
            result: Promise.resolve({
              rawOutput: Buffer.alloc(0),
              output: '',
              exitCode: 0,
              aborted: false,
            }),
          }) as never,
      );
    const tool = new AutofixCiTool(config);
    const signal = AbortSignal.timeout(1000);
    const params = {
      command: 'publish' as const,
      repro_cmd: 'echo ok',
      verify_cmd: 'echo ok',
    };
    const autoInv = tool.build(params);
    const autoDetails = await autoInv.getConfirmationDetails(signal);
    await autoDetails.onAutoConfirm?.(ApprovalMode.AUTO);
    const denied = await autoInv.execute(signal);
    expect(denied.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    const confirmedInv = tool.build(params);
    const confirmedDetails = await confirmedInv.getConfirmationDetails(signal);
    await confirmedDetails.onConfirm?.(ToolConfirmationOutcome.ProceedOnce);
    const allowed = await confirmedInv.execute(signal);
    expect(allowed.error).toBeUndefined();
    expect(launch).toHaveBeenCalled();
  });

  it('still requires shell allow rules when a saved AutofixCi allow rule auto-approves publish', async () => {
    const config = makeFakeConfig({ approvalMode: ApprovalMode.AUTO });
    (
      config as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => ({
      hasRelevantRules: () => true,
      evaluate: async (ctx: { toolName?: string }) =>
        ctx.toolName === ToolNames.AUTOFIX_CI ? 'allow' : 'ask',
      hasMatchingAskRule: () => false,
      hasMatchingAllowRule: async (ctx: { toolName?: string }) =>
        ctx.toolName === ToolNames.AUTOFIX_CI,
    });
    const launch = vi
      .spyOn(ShellExecutionService, 'executeLaunch')
      .mockImplementation(async () => ({}) as never);
    const tool = new AutofixCiTool(config);
    const inv = tool.build({
      command: 'publish' as const,
      repro_cmd: 'echo ok',
      verify_cmd: 'echo ok',
    });
    const res = await inv.execute(AbortSignal.timeout(1000));
    expect(res.error?.type).toBe(ToolErrorType.EXECUTION_DENIED);
    expect(launch).not.toHaveBeenCalled();
  });
});
