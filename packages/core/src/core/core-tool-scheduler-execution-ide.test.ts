/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config, ShellExecutionSandboxPolicy } from '../config/config.js';
import { IdeClient } from '../ide/ide-client.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { Kind, type ToolCallConfirmationDetails } from '../tools/tools.js';
import {
  CoreToolScheduler,
  type WaitingToolCall,
} from './coreToolScheduler.js';

function openPendingIdeDiff(
  scheduler: CoreToolScheduler,
  confirmationDetails: ToolCallConfirmationDetails,
  callId: string,
) {
  const internals = scheduler as unknown as {
    toolCalls: WaitingToolCall[];
    openIdeDiffIfEnabled(
      details: ToolCallConfirmationDetails,
      callId: string,
      signal: AbortSignal,
    ): Promise<void>;
  };
  const tool = new MockTool({ name: 'mock_edit', kind: Kind.Edit });
  const request = {
    callId,
    name: tool.name,
    args: {},
    isClientInitiated: false,
    prompt_id: callId,
  };
  internals.toolCalls = [
    {
      status: 'awaiting_approval',
      request,
      tool,
      invocation: tool.build(request.args),
      confirmationDetails,
    },
  ];
  return internals.openIdeDiffIfEnabled(
    confirmationDetails,
    callId,
    new AbortController().signal,
  );
}

describe('execution environment IDE boundary', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([true, false])(
    'opens host IDE diffs only for local execution (container=%s)',
    async (contained) => {
      const openDiff = vi.fn().mockResolvedValue({ status: 'rejected' });
      vi.spyOn(IdeClient, 'getInstance').mockResolvedValue({
        isDiffingEnabled: () => true,
        supportsDiffRequestIds: () => false,
        openDiff,
      } as unknown as IdeClient);
      const scheduler = new CoreToolScheduler({
        config: {
          getToolRegistry: () => undefined,
          getIdeMode: () => true,
          getExecutionEnvironment: () => (contained ? {} : undefined),
        } as unknown as Config,
        onAllToolCallsComplete: vi.fn(),
        onToolCallsUpdate: vi.fn(),
        getPreferredEditor: () => 'vscode',
        onEditorClose: vi.fn(),
      });
      const details: ToolCallConfirmationDetails = {
        type: 'edit',
        title: 'Worker edit',
        fileName: 'hosts',
        filePath: '/etc/hosts',
        fileDiff: 'worker diff',
        originalContent: 'worker original',
        newContent: 'worker updated',
        onConfirm: vi.fn(),
      };
      await openPendingIdeDiff(scheduler, details, 'worker-call');
      if (contained) {
        expect(IdeClient.getInstance).not.toHaveBeenCalled();
        expect(openDiff).not.toHaveBeenCalled();
      } else {
        expect(IdeClient.getInstance).toHaveBeenCalledWith({
          sandboxed: false,
        });
        expect(openDiff).toHaveBeenCalledWith(
          '/etc/hosts',
          'worker updated',
          expect.objectContaining({ isCurrent: expect.any(Function) }),
        );
      }
    },
  );

  it('opens sandboxed IDE diffs only for writable unmasked workspace paths and fails closed otherwise', async () => {
    const tempRoot = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), 'qwen-ide-sandbox-')),
    );
    const workspace = path.join(tempRoot, 'workspace');
    const maskedDir = path.join(workspace, '.secret');
    mkdirSync(maskedDir, { recursive: true });
    try {
      const openDiff = vi.fn().mockResolvedValue({ status: 'rejected' });
      const getInstanceSpy = vi
        .spyOn(IdeClient, 'getInstance')
        .mockResolvedValue({
          isDiffingEnabled: () => true,
          supportsDiffRequestIds: () => false,
          openDiff,
        } as unknown as IdeClient);

      const runWith = async (
        policy: ShellExecutionSandboxPolicy,
        filePath: string,
      ) => {
        const scheduler = new CoreToolScheduler({
          config: {
            getToolRegistry: () => undefined,
            getIdeMode: () => true,
            getExecutionEnvironment: () => undefined,
            getShellExecutionSandbox: () => policy,
          } as unknown as Config,
          onAllToolCallsComplete: vi.fn(),
          onToolCallsUpdate: vi.fn(),
          getPreferredEditor: () => 'vscode',
          onEditorClose: vi.fn(),
        });
        const details: ToolCallConfirmationDetails = {
          type: 'edit',
          title: 'Sandbox edit',
          fileName: path.basename(filePath),
          filePath,
          fileDiff: 'diff',
          originalContent: 'old',
          newContent: 'new',
          onConfirm: vi.fn(),
        };
        await openPendingIdeDiff(scheduler, details, 'sandbox-call');
      };

      const basePolicy: ShellExecutionSandboxPolicy = {
        workspace,
        installation: path.join(tempRoot, 'install'),
        state: path.join(tempRoot, 'state'),
        filesystem: 'workspace-write',
        network: 'closed',
        maskedPaths: [maskedDir],
      };

      // Allowed: workspace-write inside admitted workspace
      const insideFile = path.join(workspace, 'src', 'index.ts');
      await runWith(basePolicy, insideFile);
      expect(getInstanceSpy).toHaveBeenCalledWith({ sandboxed: true });
      expect(openDiff).toHaveBeenCalledWith(
        insideFile,
        'new',
        expect.objectContaining({ isCurrent: expect.any(Function) }),
      );

      getInstanceSpy.mockClear();
      openDiff.mockClear();

      // Denied: read-only filesystem policy
      await runWith({ ...basePolicy, filesystem: 'read-only' }, insideFile);
      expect(getInstanceSpy).not.toHaveBeenCalled();
      expect(openDiff).not.toHaveBeenCalled();

      // Denied: outside admitted workspace
      await runWith(basePolicy, path.join(tempRoot, 'outside.ts'));
      expect(getInstanceSpy).not.toHaveBeenCalled();
      expect(openDiff).not.toHaveBeenCalled();

      // Denied: inside maskedPaths
      await runWith(basePolicy, path.join(maskedDir, 'key.env'));
      expect(getInstanceSpy).not.toHaveBeenCalled();
      expect(openDiff).not.toHaveBeenCalled();

      // Fails closed cleanly when IDE HTTP endpoint rejects openDiff
      openDiff.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await expect(runWith(basePolicy, insideFile)).resolves.toBeUndefined();
      expect(openDiff).toHaveBeenCalledWith(
        insideFile,
        'new',
        expect.objectContaining({ isCurrent: expect.any(Function) }),
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
