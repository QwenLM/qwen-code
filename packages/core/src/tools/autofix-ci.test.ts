/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { makeFakeConfig } from '../test-utils/config.js';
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
});
