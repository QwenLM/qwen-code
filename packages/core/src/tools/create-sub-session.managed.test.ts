/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { toolCallIdContext } from '../utils/promptIdContext.js';
import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type {
  Config,
  SubSessionSpawner,
  SubSessionWorkspaceBinding,
} from '../config/config.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { CreateSubSessionTool } from './create-sub-session.js';
import { ToolConfirmationOutcome } from './tools.js';

const GEN = '11111111-1111-4111-8111-111111111111';

function makeManagedConfig(opts?: {
  spawner?: SubSessionSpawner;
  approvalMode?: ApprovalMode;
  binding?: SubSessionWorkspaceBinding;
  permissionManager?: PermissionManager;
}): Config {
  const binding: SubSessionWorkspaceBinding = opts?.binding ?? {
    workspaceId: 'ws_alpha',
    workspaceCwd: 'managed:ws_alpha',
    workspaceGeneration: GEN,
    sameWorkspace: false,
    managedWorkspaceId: 'ws_alpha',
    managedWorkspaceDisplayName: 'Alpha Workspace',
    managedApprovalMode: 'default',
  };
  return {
    getApprovalMode: () => opts?.approvalMode ?? ApprovalMode.DEFAULT,
    getSubSessionSpawner: () => opts?.spawner,
    getSubSessionWorkspaceResolver: () => async () => binding,
    getPermissionManager: () => opts?.permissionManager,
  } as unknown as Config;
}

describe('CreateSubSessionTool (0.x child) — managed workspace targets', () => {
  it('validates managed:<workspaceId> syntax and rejects combining managed: with daemon', () => {
    const tool = new CreateSubSessionTool(makeManagedConfig());
    for (const bad of [
      'managed:',
      'managed:../bad',
      'managed:a/b',
      'managed:a b',
    ]) {
      expect(() => tool.build({ prompt: 'check', workspace: bad })).toThrow(
        /invalid managed workspace target/i,
      );
    }
    expect(() =>
      tool.build({
        prompt: 'check',
        workspace: 'managed:ws_alpha',
        daemon: 'devbox',
      }),
    ).toThrow(/cannot be combined/i);
    expect(() =>
      tool.build({
        prompt: 'check',
        workspace: 'managed:ws_alpha',
        isolation: 'worktree',
      }),
    ).toThrow(/worktree/i);
  });

  it('shows Managed Workspace display name and approval mode in confirmation details (never a fake local path)', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'ms_1',
      taskId: 'ms_1:mt_1',
      managedWorkspaceId: 'ws_alpha',
      managedWorkspaceDisplayName: 'Alpha Workspace',
      managedTurnId: 'mt_1',
      result: 'all checks green',
      stopReason: 'end_turn',
    }));
    const tool = new CreateSubSessionTool(makeManagedConfig({ spawner }));
    const invocation = tool.build({
      prompt: 'run tests',
      workspace: 'managed:ws_alpha',
      completion: 'first-turn',
    });

    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(confirmation).toBeTruthy();
    expect(confirmation && confirmation.type === 'exec').toBe(true);
    if (confirmation && confirmation.type === 'exec') {
      expect(confirmation.approvalText).toContain(
        'Managed Workspace: "Alpha Workspace" (ws_alpha)',
      );
      expect(confirmation.approvalText).toContain('Approval Mode: default');
      expect(confirmation.approvalText).not.toContain('Workspace: "managed:');
      await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    }

    const result = await toolCallIdContext.run('call-1', () =>
      invocation.execute(new AbortController().signal),
    );
    expect(spawner).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: 'managed:ws_alpha',
        workspaceGeneration: GEN,
        completion: 'first-turn',
        idempotencyKey: 'call-1',
      }),
    );
    const display = String(result.returnDisplay);
    const content = String(result.llmContent);
    expect(display).toContain('Alpha Workspace');
    expect(display).toContain('mt_1');
    expect(display).not.toContain('qwen-session://');
    expect(content).toContain('all checks green');
    expect(content).not.toContain('qwen-session://');
  });

  it('honors permissions.deny rules matching workspace:managed:<id>', async () => {
    const pm = new PermissionManager({
      getProjectRoot: () => '/tmp/project',
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [
        'create_sub_session(workspace:managed:ws_alpha)',
      ],
    } as unknown as Config);
    pm.initialize();
    const tool = new CreateSubSessionTool(
      makeManagedConfig({
        spawner: vi.fn(async () => ({ sessionId: 'ms_1' })),
        permissionManager: pm,
      }),
    );
    const invocation = tool.build({
      prompt: 'blocked',
      workspace: 'managed:ws_alpha',
    });
    await expect(
      invocation.getConfirmationDetails(new AbortController().signal),
    ).rejects.toThrow(/denied/i);
  });
});
