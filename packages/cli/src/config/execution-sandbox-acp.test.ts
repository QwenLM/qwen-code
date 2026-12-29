/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadCliConfig, type CliArgs } from './config.js';
import type { Settings } from './settings.js';
import type { ShellExecutionSandboxPolicy } from '@qwen-code/qwen-code-core';

describe('loadCliConfig direct ACP support under tools.executionSandbox', () => {
  let root: string;
  let workspace: string;
  let installation: string;
  let state: string;
  let policy: ShellExecutionSandboxPolicy;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cli-acp-sandbox-'));
    workspace = path.join(root, 'workspace');
    installation = path.join(root, 'installation');
    state = path.join(root, 'state');
    fs.mkdirSync(workspace, { recursive: true });
    fs.mkdirSync(installation, { recursive: true });
    fs.mkdirSync(state, { recursive: true });
    policy = {
      workspace,
      installation,
      state,
      filesystem: 'workspace-write',
      network: 'closed',
      requestedBackend: 'auto',
    };
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('admits --acp with shellExecutionSandbox and keeps IDE mode disabled', async () => {
    const argv = { acp: true } as unknown as CliArgs;
    const settings: Settings = { ide: { enabled: true } };

    const config = await loadCliConfig(
      settings,
      argv,
      workspace,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      { shellExecutionSandbox: policy },
    );

    expect(config.getExperimentalZedIntegration()).toBe(true);
    expect(config.getShellExecutionSandbox()?.workspace).toBe(
      fs.realpathSync(workspace),
    );
    expect(config.getIdeMode()).toBe(false);
    expect(() => config.setIdeMode(true)).toThrow(
      /only supports IDE integration in interactive terminal sessions/,
    );
  });

  it('still rejects --acp under shellExecutionSandbox when paired with session MCP servers or provisional workspace', async () => {
    const argv = { acp: true } as unknown as CliArgs;

    await expect(
      loadCliConfig(
        {},
        argv,
        workspace,
        [],
        undefined,
        undefined,
        {
          injected: { command: 'node', args: ['server.js'] },
        },
        undefined,
        false,
        { shellExecutionSandbox: policy },
      ),
    ).rejects.toThrow(/does not yet support/);

    await expect(
      loadCliConfig(
        {},
        argv,
        workspace,
        [],
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        { shellExecutionSandbox: policy, provisionalWorkspace: true },
      ),
    ).rejects.toThrow(/does not yet support/);
  });
});
