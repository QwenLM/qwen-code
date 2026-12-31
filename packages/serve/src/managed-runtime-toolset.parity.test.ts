/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '@qwen-code/qwen-code-core/config/approval-mode.js';
import { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { ShellExecutionService } from '@qwen-code/qwen-code-core/services/shellExecutionService.js';
import {
  ManagedWorkerToolConfig,
  createManagedToolSet,
} from './managed-runtime-toolset.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('ManagedWorkerToolConfig core Config parity', () => {
  it('anchors foreground launches in the session even when a command selects another directory', async () => {
    const workspace = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'managed-worker-policy-')),
    );
    tempDirs.push(workspace);
    const session = path.join(workspace, 'session');
    const cwd = path.join(session, 'nested');
    fs.mkdirSync(cwd, { recursive: true });
    const toolSet = createManagedToolSet(session, 'worker-policy', workspace);
    vi.stubEnv('QWEN_CODE_EXECUTION_POLICY_ENABLED', '1');
    const execute = vi
      .spyOn(ShellExecutionService, 'execute')
      .mockRejectedValue(new Error('test launch'));
    await expect(
      toolSet.tools
        .get('run_shell_command')!
        .build({
          command: 'echo ok',
          directory: cwd,
        })
        .execute(new AbortController().signal),
    ).rejects.toThrow('test launch');
    expect(execute.mock.calls[0]?.[1]).toBe(cwd);
    expect(execute.mock.calls[0]?.[5]).toMatchObject({
      sessionRoot: session,
      executionPolicy: { enabled: true, sessionRoot: session },
    });
  });

  it('matches the eager core Config behavior-shaping defaults', async () => {
    const dir = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'managed-worker-parity-')),
    );
    tempDirs.push(dir);
    const sessionId = 'parity-session';
    const worker = new ManagedWorkerToolConfig(dir, sessionId, dir);
    const core = new Config({
      sessionId,
      targetDir: dir,
      cwd: dir,
      includeDirectories: [dir],
      model: 'managed-runtime-worker',
      debugMode: false,
      usageStatisticsEnabled: false,
      approvalMode: ApprovalMode.YOLO,
      fileCheckpointingEnabled: false,
      fileReadCacheDisabled: true,
      todoWriteEnabled: true,
      artifactRecordingSupported: false,
    });

    expect(worker.getFileFilteringOptions()).toEqual(
      core.getFileFilteringOptions(),
    );
    expect(worker.getShellExecutionConfig()).toEqual(
      core.getShellExecutionConfig(),
    );
    expect(worker.getGitCoAuthor()).toEqual(core.getGitCoAuthor());
    expect(worker.getUseRipgrep()).toBe(core.getUseRipgrep());
    expect(worker.getUseBuiltinRipgrep()).toBe(core.getUseBuiltinRipgrep());
    expect(worker.getApprovalMode()).toBe(core.getApprovalMode());
    expect(worker.getFileReadCacheDisabled()).toBe(
      core.getFileReadCacheDisabled(),
    );
    expect(worker.getShouldUseNodePtyShell()).toBe(
      core.getShouldUseNodePtyShell(),
    );
    expect(worker.getTruncateToolOutputThreshold()).toBe(
      core.getTruncateToolOutputThreshold(),
    );
    expect(worker.getTruncateToolOutputLines()).toBe(
      core.getTruncateToolOutputLines(),
    );
    expect(worker.getFileHistoryService().isEnabled()).toBe(false);
    await expect(
      worker.getFileHistoryService().trackEdit(path.join(dir, 'sample.txt')),
    ).resolves.toBeUndefined();
  });
});
