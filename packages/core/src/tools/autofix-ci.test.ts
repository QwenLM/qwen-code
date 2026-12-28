/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  AUTOFIX_CI_TIMEOUT_MS,
  AutofixCiTool,
  buildAutofixCiArgs,
  type AutofixCiParams,
} from './autofix-ci.js';
import { ToolErrorType } from './tool-error.js';
import { ToolNames } from './tool-names.js';
import { ToolConfirmationOutcome } from './tools.js';
const launchResult = (pid: number | undefined = 1, error?: Error) =>
  ({
    pid,
    result: Promise.resolve({
      rawOutput: Buffer.alloc(0),
      output: '',
      exitCode: error ? null : 0,
      aborted: false,
      error,
    }),
  }) as never;
describe('AutofixCiTool', () => {
  it('validates allowed options per subcommand and builds deterministic CLI args', () => {
    const tool = new AutofixCiTool(makeFakeConfig());
    const validate = (params: AutofixCiParams) =>
      tool.validateToolParams(params);
    expect(
      validate({ command: 'probe', branch: 'main', gate: true }),
    ).toBeNull();
    expect(validate({ command: 'status', gate: false })).toBeNull();
    expect(validate({ command: 'ci-log', run_id: 7, force: false })).toBeNull();
    expect(AUTOFIX_CI_TIMEOUT_MS).toBeGreaterThan(15 * 60 * 1000);
    expect(
      validate({
        command: 'cleanup',
        repo: 'acme/demo',
        host: 'github.com',
        branch: 'main',
      }),
    ).toBeNull();
    for (const [params, message] of [
      [{ command: 'probe', repro_cmd: 'npm test' }, 'not allowed'],
      [{ command: 'ci-log' }, 'positive integer run_id'],
      [{ command: 'rerun', run_id: 0 }, 'positive integer run_id'],
      [{ command: 'publish' }, 'repro_cmd'],
    ] as const) {
      expect(validate(params)).toContain(message);
    }
    expect(
      buildAutofixCiArgs({
        command: 'probe',
        repo: 'acme/demo',
        branch: 'main',
        gate: true,
        apply_rerun: true,
      }),
    ).toEqual([
      'probe',
      '--repo=acme/demo',
      '--branch=main',
      '--gate',
      '--apply-rerun',
    ]);
    expect(
      buildAutofixCiArgs({ command: 'ci-log', run_id: 42, lines: 120 }),
    ).toEqual(['ci-log', '42', '--lines=120']);
  });
  it('defaults read-only commands to allow, mutating to ask, and honors shell ask rules', async () => {
    const tool = new AutofixCiTool(makeFakeConfig());
    const signal = new AbortController().signal;
    expect([
      await tool
        .build({ command: 'status', branch: 'main' })
        .getDefaultPermission(),
      await tool
        .build({ command: 'probe', branch: 'main' })
        .getDefaultPermission(),
      await tool
        .build({ command: 'probe', branch: 'main', apply_rerun: true })
        .getDefaultPermission(),
    ]).toEqual(['allow', 'allow', 'ask']);
    const publishInv = tool.build({
      command: 'publish',
      repro_cmd: 'npm test',
      verify_cmd: 'npm test',
    });
    expect(await publishInv.getDefaultPermission()).toBe('ask');
    expect(await publishInv.getConfirmationDetails(signal)).toMatchObject({
      type: 'exec',
      rootCommand: 'qwen',
    });
    expect(AutofixCiTool.Name).toBe(ToolNames.AUTOFIX_CI);
    const askConfig = makeFakeConfig();
    (
      askConfig as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => ({
      hasRelevantRules: () => true,
      evaluate: async () => 'ask',
      hasMatchingAskRule: () => true,
      hasMatchingAllowRule: async () => false,
    });
    const askTool = new AutofixCiTool(askConfig);
    expect([askTool.shouldDefer, askTool.isOutputMarkdown]).toEqual([
      true,
      false,
    ]);
    for (const inv of [
      askTool.build({
        command: 'publish',
        repro_cmd: 'npm test',
        verify_cmd: 'npm test',
      }),
      askTool.build({ command: 'status', branch: 'main' }),
    ]) {
      expect([
        await inv.getDefaultPermission(),
        inv.requiresUserInteraction?.(),
      ]).toEqual(['ask', true]);
      expect(await inv.getConfirmationDetails(signal)).toMatchObject({
        hideAlwaysAllow: true,
        permissionRules: [],
      });
    }
  });
  it('streams stdout separately, handles launch errors/abort/cap, and enforces denied shell, publish, and PLAN rules', async () => {
    const tool = new AutofixCiTool(makeFakeConfig());
    const signal = new AbortController().signal;
    const executeSpy = vi
      .spyOn(ShellExecutionService, 'executeLaunch')
      .mockImplementation(async (_launch, onOutput) => {
        onOutput({
          type: 'data',
          stream: 'stdout',
          chunk: '{"action":"healthy"}',
        });
        onOutput({ type: 'data', stream: 'stderr', chunk: 'warning only' });
        return launchResult();
      });
    const inv = tool.build({ command: 'probe', branch: 'main', gate: true });
    const res = await inv.execute(signal);
    expect([res.error, String(res.llmContent)]).toEqual([
      undefined,
      '{"action":"healthy"}',
    ]);
    expect(executeSpy.mock.calls[0]?.[5]).toEqual({ streamStdout: true });
    expect(inv.getDescription()).toContain('probe');
    executeSpy.mockResolvedValueOnce(
      launchResult(undefined, new Error('spawn failed')),
    );
    expect((await inv.execute(signal)).error?.message).toContain(
      'failed to launch',
    );
    executeSpy.mockResolvedValueOnce(launchResult());
    const quiet = await inv.execute(signal);
    expect([quiet.error, String(quiet.llmContent)]).toEqual([undefined, '{}']);
    expect(
      (await inv.execute(AbortSignal.abort() as AbortSignal)).error?.message,
    ).toContain('cancelled');
    const deniedConfig = makeFakeConfig({ approvalMode: ApprovalMode.DEFAULT });
    (
      deniedConfig as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => ({
      hasRelevantRules: () => true,
      evaluate: async (ctx: { toolName?: string; command?: string }) =>
        ctx.toolName === ToolNames.AUTOFIX_CI
          ? 'allow'
          : ctx.command?.includes('rm -rf')
            ? 'deny'
            : 'default',
      hasMatchingAskRule: () => false,
      hasMatchingAllowRule: async () => false,
    });
    const deniedTool = new AutofixCiTool(deniedConfig);
    const deniedInv = deniedTool.build({
      command: 'publish',
      repro_cmd: 'rm -rf /tmp/x',
      verify_cmd: 'npm test',
    });
    expect(await deniedInv.getDefaultPermission()).toBe('allow');
    expect((await deniedInv.execute(signal)).error?.type).toBe(
      ToolErrorType.EXECUTION_DENIED,
    );
    expect(
      deniedTool.toAutoClassifierInput({
        command: 'publish',
        repro_cmd: 'npm test',
        verify_cmd: 'npm test',
      }),
    ).toMatchObject({
      command: 'publish',
      repro_cmd: 'npm test',
    });
    expect(
      (
        await deniedTool
          .build({
            command: 'publish',
            repro_cmd: 'npm test',
            verify_cmd: 'npm test',
          })
          .execute(signal)
      ).error?.type,
    ).toBe(ToolErrorType.EXECUTION_DENIED);
    const planTool = new AutofixCiTool(
      makeFakeConfig({ approvalMode: ApprovalMode.PLAN }),
    );
    expect(
      (
        await planTool
          .build({ command: 'prepare', branch: 'main' })
          .execute(signal)
      ).error?.type,
    ).toBe(ToolErrorType.EXECUTION_DENIED);
    executeSpy.mockImplementationOnce(async (_launch, onOutput) => {
      onOutput({
        type: 'data',
        stream: 'stdout',
        chunk: 'x'.repeat(3 * 1024 * 1024),
      });
      return launchResult();
    });
    const capped = await tool
      .build({ command: 'status', branch: 'main' })
      .execute(signal);
    expect(String(capped.llmContent).length).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
  });

  it('requires shell allow rules for AUTO publish after fallback auto-confirm and honors explicit confirmation', async () => {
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
      .mockResolvedValue(launchResult());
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
    expect((await autoInv.execute(signal)).error?.type).toBe(
      ToolErrorType.EXECUTION_DENIED,
    );
    const confirmedInv = tool.build(params);
    const confirmedDetails = await confirmedInv.getConfirmationDetails(signal);
    await confirmedDetails.onConfirm?.(ToolConfirmationOutcome.ProceedOnce);
    expect((await confirmedInv.execute(signal)).error).toBeUndefined();
    expect(launch).toHaveBeenCalled();
  });
});
