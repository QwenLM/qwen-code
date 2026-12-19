/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { AutofixCiTool, buildAutofixCiArgs } from './autofix-ci.js';
import { ToolNames } from './tool-names.js';

describe('AutofixCiTool', () => {
  it('validates allowed options per subcommand and rejects unknown/mismatched parameters', () => {
    const tool = new AutofixCiTool(makeFakeConfig());

    expect(
      tool.validateToolParams({ command: 'probe', branch: 'main', gate: true }),
    ).toBeNull();
    expect(
      tool.validateToolParams({ command: 'probe', repro_cmd: 'npm test' }),
    ).toContain('not allowed');
    expect(tool.validateToolParams({ command: 'ci-log' })).toContain(
      'positive integer run_id',
    );
    expect(tool.validateToolParams({ command: 'rerun', run_id: 0 })).toContain(
      'positive integer run_id',
    );
    expect(tool.validateToolParams({ command: 'publish' })).toContain(
      'repro_cmd',
    );
    expect(
      tool.validateToolParams({
        command: 'publish',
        repro_cmd: 'npm test',
        verify_cmd: 'npm test',
        strategy: 'revert',
      }),
    ).toBeNull();
  });

  it('builds deterministic CLI arguments without shell interpolation', () => {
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
      buildAutofixCiArgs({
        command: 'ci-log',
        run_id: 42,
        lines: 120,
      }),
    ).toEqual(['ci-log', '42', '--lines=120']);
  });

  it('defaults read-only commands to allow and mutating commands to ask', async () => {
    const tool = new AutofixCiTool(makeFakeConfig());

    const statusInv = tool.build({ command: 'status', branch: 'main' });
    expect(await statusInv.getDefaultPermission()).toBe('allow');

    const probeReadOnly = tool.build({ command: 'probe', branch: 'main' });
    expect(await probeReadOnly.getDefaultPermission()).toBe('allow');

    const probeWithRerun = tool.build({
      command: 'probe',
      branch: 'main',
      apply_rerun: true,
    });
    expect(await probeWithRerun.getDefaultPermission()).toBe('ask');

    const publishInv = tool.build({
      command: 'publish',
      repro_cmd: 'npm test',
      verify_cmd: 'npm test',
    });
    expect(await publishInv.getDefaultPermission()).toBe('ask');
    expect(
      await publishInv.getConfirmationDetails(new AbortController().signal),
    ).toMatchObject({
      type: 'exec',
      rootCommand: 'qwen',
    });
    expect(AutofixCiTool.Name).toBe(ToolNames.AUTOFIX_CI);
  });

  it('stays deferred, hides always-allow for mutating commands, and requires interaction when shell rules force ask', async () => {
    const config = makeFakeConfig();
    const pm = {
      hasRelevantRules: () => true,
      evaluate: async () => 'ask',
      hasMatchingAskRule: () => true,
      hasMatchingAllowRule: async () => false,
    };
    (
      config as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => pm;

    const tool = new AutofixCiTool(config);
    expect(tool.shouldDefer).toBe(true);
    expect(tool.isOutputMarkdown).toBe(false);

    const publishInv = tool.build({
      command: 'publish',
      repro_cmd: 'npm test',
      verify_cmd: 'npm test',
    });
    expect(publishInv.requiresUserInteraction?.()).toBe(false);
    expect(
      await publishInv.getConfirmationDetails(new AbortController().signal),
    ).toMatchObject({ hideAlwaysAllow: true });

    const probeRerunInv = tool.build({
      command: 'probe',
      branch: 'main',
      apply_rerun: true,
    });
    expect(
      await probeRerunInv.getConfirmationDetails(new AbortController().signal),
    ).toMatchObject({ hideAlwaysAllow: true });

    const statusInv = tool.build({ command: 'status', branch: 'main' });
    expect(await statusInv.getDefaultPermission()).toBe('ask');
    expect(statusInv.requiresUserInteraction?.()).toBe(true);
    expect(
      await statusInv.getConfirmationDetails(new AbortController().signal),
    ).toMatchObject({ hideAlwaysAllow: true });
  });

  it('streams stdout separately from stderr, reports launch errors, and uses the quiet gate contract', async () => {
    const config = makeFakeConfig();
    const executeSpy = vi
      .spyOn(ShellExecutionService, 'executeLaunch')
      .mockImplementation(async (_launch, onOutput) => {
        onOutput({
          type: 'data',
          stream: 'stdout',
          chunk: '{"action":"healthy"}',
        });
        onOutput({ type: 'data', stream: 'stderr', chunk: 'warning only' });
        return {
          pid: 1,
          result: Promise.resolve({
            rawOutput: Buffer.alloc(0),
            output: '',
            exitCode: 0,
            aborted: false,
            error: undefined,
          }),
        } as never;
      });

    const tool = new AutofixCiTool(config);
    const inv = tool.build({
      command: 'probe',
      branch: 'main',
      gate: true,
    });
    const res = await inv.execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(String(res.llmContent)).toBe('{"action":"healthy"}');
    expect(executeSpy.mock.calls[0]?.[5]).toEqual({ streamStdout: true });

    executeSpy.mockResolvedValueOnce({
      pid: undefined,
      result: Promise.resolve({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: null,
        aborted: false,
        error: new Error('spawn failed'),
      }),
    } as never);
    const failed = await inv.execute(new AbortController().signal);
    expect(failed.error?.message).toContain('failed to launch');

    const gateInv = tool.build({
      command: 'probe',
      branch: 'main',
      gate: true,
    });
    expect(gateInv.getDescription()).toContain('probe');
  });

  it('returns a quiet gate result on empty stdout, refuses denied shell rules, and respects abort', async () => {
    const config = makeFakeConfig();
    const tool = new AutofixCiTool(config);

    let outputCap = 0;
    vi.spyOn(ShellExecutionService, 'executeLaunch').mockResolvedValue({
      pid: 1,
      result: Promise.resolve({
        rawOutput: Buffer.alloc(0),
        output: '',
        exitCode: 0,
        aborted: false,
        error: undefined,
      }),
    } as never);
    const quietGate = tool.build({
      command: 'probe',
      branch: 'main',
      gate: true,
    });
    const quiet = await quietGate.execute(new AbortController().signal);
    expect(quiet.error).toBeUndefined();
    expect(String(quiet.llmContent)).toBe('{}');

    const aborted = await quietGate.execute(AbortSignal.abort() as AbortSignal);
    expect(aborted.error?.message).toContain('cancelled');

    const pm = {
      hasRelevantRules: () => true,
      evaluate: async () => 'deny',
      hasMatchingAskRule: () => false,
      hasMatchingAllowRule: async () => false,
    };
    const deniedConfig = makeFakeConfig();
    (
      deniedConfig as unknown as { getPermissionManager: () => unknown }
    ).getPermissionManager = () => pm;
    const deniedTool = new AutofixCiTool(deniedConfig);
    const deniedInv = deniedTool.build({
      command: 'prepare',
      branch: 'main',
    });
    expect(await deniedInv.getDefaultPermission()).toBe('allow');
    const denied = await deniedInv.execute(new AbortController().signal);
    expect(denied.error?.message).toContain('Permission rules deny');

    vi.spyOn(ShellExecutionService, 'executeLaunch').mockImplementation(
      async (_launch, onOutput) => {
        onOutput({
          type: 'data',
          stream: 'stdout',
          chunk: 'x'.repeat(3 * 1024 * 1024),
        });
        return {
          pid: 1,
          result: Promise.resolve({
            rawOutput: Buffer.alloc(0),
            output: '',
            exitCode: 0,
            aborted: false,
            error: undefined,
          }),
        } as never;
      },
    );
    const cappedInv = tool.build({ command: 'status', branch: 'main' });
    const capped = await cappedInv.execute(new AbortController().signal);
    outputCap = String(capped.llmContent).length;
    expect(outputCap).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
