/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import {
  AutofixCiTool,
  buildAutofixCiArgs,
  type AutofixCiParams,
} from './autofix-ci.js';
import { ToolNames } from './tool-names.js';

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
  it('validates allowed options per subcommand and rejects unknown/mismatched parameters', () => {
    const tool = new AutofixCiTool(makeFakeConfig());
    const validate = (params: AutofixCiParams) =>
      tool.validateToolParams(params);

    expect(
      validate({ command: 'probe', branch: 'main', gate: true }),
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
      validate({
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
      buildAutofixCiArgs({ command: 'ci-log', run_id: 42, lines: 120 }),
    ).toEqual(['ci-log', '42', '--lines=120']);
  });

  it('defaults read-only commands to allow and mutating commands to ask', async () => {
    const tool = new AutofixCiTool(makeFakeConfig());
    const perm = (params: AutofixCiParams) =>
      tool.build(params).getDefaultPermission();
    const signal = new AbortController().signal;

    expect(await perm({ command: 'status', branch: 'main' })).toBe('allow');
    expect(await perm({ command: 'probe', branch: 'main' })).toBe('allow');
    expect(
      await perm({ command: 'probe', branch: 'main', apply_rerun: true }),
    ).toBe('ask');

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
    const signal = new AbortController().signal;
    expect(tool.shouldDefer).toBe(true);
    expect(tool.isOutputMarkdown).toBe(false);

    const publishInv = tool.build({
      command: 'publish',
      repro_cmd: 'npm test',
      verify_cmd: 'npm test',
    });
    expect(publishInv.requiresUserInteraction?.()).toBe(false);
    expect(await publishInv.getConfirmationDetails(signal)).toMatchObject({
      hideAlwaysAllow: true,
    });

    const probeRerunInv = tool.build({
      command: 'probe',
      branch: 'main',
      apply_rerun: true,
    });
    expect(await probeRerunInv.getConfirmationDetails(signal)).toMatchObject({
      hideAlwaysAllow: true,
    });

    const statusInv = tool.build({ command: 'status', branch: 'main' });
    expect(await statusInv.getDefaultPermission()).toBe('ask');
    expect(statusInv.requiresUserInteraction?.()).toBe(true);
    expect(await statusInv.getConfirmationDetails(signal)).toMatchObject({
      hideAlwaysAllow: true,
    });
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
        return launchResult();
      });

    const tool = new AutofixCiTool(config);
    const signal = new AbortController().signal;
    const inv = tool.build({
      command: 'probe',
      branch: 'main',
      gate: true,
    });
    const res = await inv.execute(signal);
    expect(res.error).toBeUndefined();
    expect(String(res.llmContent)).toBe('{"action":"healthy"}');
    expect(executeSpy.mock.calls[0]?.[5]).toEqual({ streamStdout: true });

    executeSpy.mockResolvedValueOnce(
      launchResult(undefined, new Error('spawn failed')),
    );
    const failed = await inv.execute(signal);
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

    vi.spyOn(ShellExecutionService, 'executeLaunch').mockResolvedValue(
      launchResult(),
    );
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
        return launchResult();
      },
    );
    const cappedInv = tool.build({ command: 'status', branch: 'main' });
    const capped = await cappedInv.execute(new AbortController().signal);
    expect(String(capped.llmContent).length).toBeLessThanOrEqual(
      2 * 1024 * 1024,
    );
  });
});
