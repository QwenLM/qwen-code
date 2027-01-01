/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import {
  CreateSubSessionTool,
  MAX_SUB_SESSION_PROMPT_CHARS,
} from './create-sub-session.js';
import { ToolConfirmationOutcome } from './tools.js';
import { ApprovalMode } from '../config/approval-mode.js';
import { PermissionManager } from '../permissions/permission-manager.js';
import { confirmAutomaticReviewOnAllow } from '../permissions/autoMode.js';
import type {
  Config,
  SubSessionSpawner,
  SubSessionWorkspaceBinding,
} from '../config/config.js';

function makeConfig(
  spawner?: SubSessionSpawner,
  approvalMode = ApprovalMode.DEFAULT,
  sameWorkspace = false,
): Config {
  return {
    getApprovalMode: () => approvalMode,
    getSubSessionSpawner: () => spawner,
    getSubSessionWorkspaceResolver: () => async () => ({
      workspaceId: 'repo-b',
      workspaceCwd: '/canonical/other repo',
      workspaceGeneration: 'generation-b',
      sameWorkspace,
    }),
  } as unknown as Config;
}

describe('CreateSubSessionTool on a linked daemon', () => {
  it('validates the daemon parameter', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() => tool.build({ prompt: 'p', daemon: 'devbox' })).toThrow(
      'requires "workspace"',
    );
    for (const extra of [
      { name: 'new' },
      { model: 'new' },
      { reasoningEffort: 'low' as const },
    ]) {
      expect(() =>
        tool.build({
          prompt: 'p',
          daemon: 'devbox',
          workspace: 'w',
          sessionId: 's',
          ...extra,
        }),
      ).toThrow('cannot be combined with "sessionId"');
    }
    expect(() =>
      tool.build({ prompt: 'p', daemon: 'dev box', workspace: 'w' }),
    ).toThrow('must be a link name');
  });

  it.each(['first-turn', 'sent'] as const)(
    'includes the remote session in approval and %s dispatch',
    async (completion) => {
      const spawner = vi.fn(async () => ({ sessionId: 'child' }));
      const params = {
        daemon: 'devbox',
        workspace: 'repo-b',
        sessionId: 'child',
        prompt: 'continue',
        completion,
      };
      const invocation = new CreateSubSessionTool(makeConfig(spawner)).build(
        params,
      );
      const signal = new AbortController().signal;
      const confirmation = await invocation.getConfirmationDetails(signal);
      expect(confirmation).toMatchObject({
        approvalText: expect.stringContaining('Session: "child"'),
      });
      await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
      await invocation.execute(signal);
      expect(spawner).toHaveBeenCalledWith({
        ...params,
        workspaceGeneration: 'generation-b',
      });
    },
  );

  it('resolves on the daemon, names it for the approver and the classifier, and reports plain text', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'child-1',
      result: 'ok',
      workspaceCwd: '/srv/repo',
    }));
    const config = makeConfig(spawner);
    const resolveWorkspace = vi.fn(async () => ({
      workspaceId: 'repo-b',
      workspaceCwd: '/srv/repo',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    }));
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const tool = new CreateSubSessionTool(config);
    const params = { prompt: 'do X', workspace: 'repo', daemon: 'devbox' };
    expect(tool.toAutoClassifierInput(params)).toMatchObject({
      daemon: 'devbox',
    });
    const invocation = tool.build(params);
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(resolveWorkspace).toHaveBeenCalledWith('repo', 'devbox');
    expect(invocation.getDescription()).toBe(
      '[first-turn] in "/srv/repo" on daemon "devbox": do X',
    );
    expect(confirmation).toMatchObject({
      approvalText: 'Daemon: "devbox"\nWorkspace: "/srv/repo"\n\ndo X',
    });
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await invocation.execute(signal);
    expect(spawner).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: 'repo',
        workspaceGeneration: 'generation-b',
        daemon: 'devbox',
      }),
    );
    const link =
      '[child-1](qwen-remote-session://devbox/child-1?workspace=repo-b&generation=generation-b) on daemon "devbox"';
    // Web Shell shows this text as the tool result, so it carries the link.
    expect(res.llmContent).toContain(`Sub-session ${link}`);
    expect(String(res.llmContent)).not.toContain('qwen-session://');
    expect(res.returnDisplay).toBe(
      '[child-1](qwen-remote-session://devbox/child-1?workspace=repo-b&generation=generation-b) on daemon "devbox" completed',
    );
  });

  it('applies daemon rules to launches there only', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => ['create_sub_session(daemon:devbox)'],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    permissions.initialize();
    const config = makeConfig();
    config.getPermissionManager = () => permissions;
    const tool = new CreateSubSessionTool(config);
    const signal = new AbortController().signal;
    await expect(
      tool
        .build({ prompt: 'p', workspace: 'repo', daemon: 'devbox' })
        .getConfirmationDetails(signal),
    ).rejects.toThrow('denied');
    await expect(
      tool
        .build({ prompt: 'p', workspace: 'repo' })
        .getConfirmationDetails(signal),
    ).resolves.toMatchObject({ type: 'exec' });
  });
});

describe('CreateSubSessionTool', () => {
  it('advertises persistent ownership within the deferred catalog limit', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const hint = tool.description.split('\n')[0];
    expect(tool.alwaysListsWhenToUse).toBe(true);
    expect(hint.length).toBeLessThanOrEqual(160);
    expect(hint).toContain('Prefer create_sub_session');
    expect(hint).toContain('stacked worktrees');
    expect(tool.description).toContain('one owner per PR');
  });

  it.each(['first-turn', 'sent'] as const)(
    'reports the local checkout for %s',
    async (completion) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'child',
        workspaceCwd: '/repo',
        worktreePath: '/repo/.qwen/worktrees/task',
      }));
      const tool = new CreateSubSessionTool(makeConfig(spawner));
      const params = {
        prompt: 'edit',
        isolation: 'worktree' as const,
        completion,
      };
      expect(() => tool.build({ ...params, workspace: '/other' })).toThrow(
        /workspace/,
      );
      expect(() => tool.build({ ...params, sessionId: 'existing' })).toThrow(
        /sessionId/,
      );
      expect(tool.toAutoClassifierInput(params)).toMatchObject({
        isolation: 'worktree',
      });
      const result = await tool
        .build(params)
        .execute(new AbortController().signal);
      expect(spawner).toHaveBeenCalledWith(params);
      expect(result.llmContent).toContain(
        'qwen-session://child?workspace=%2Frepo',
      );
      expect(result.llmContent).toContain('/repo/.qwen/worktrees/task');
    },
  );

  it('has the correct name and documents recovery before resending', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(tool.name).toBe('create_sub_session');
    expect(tool.description).toContain('## Recovery\n');
    expect(tool.description).toContain(
      'wait_sub_sessions (taskIds: [taskId], timeoutMs: 0)',
    );
    expect(tool.description).toContain(
      'otherwise first check list_sub_sessions',
    );
    expect(tool.description).toContain('No match does not prove non-dispatch');
    expect(tool.description).toContain('sessionId addresses a new follow-up');
  });

  it('rejects an unsafe model id at validation, matching the daemon boundary', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() =>
      tool.build({ prompt: 'do X', model: 'm'.repeat(257) }),
    ).toThrow(/at most 256 characters/);
    expect(() => tool.build({ prompt: 'do X', model: 'bad\nmodel' })).toThrow(
      /control characters/,
    );
  });

  it('rejects an unknown reasoningEffort at validation', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() =>
      tool.build({
        prompt: 'do X',
        reasoningEffort: 'highest',
      } as never),
    ).toThrow(/reasoningEffort/);
  });

  it('passes a target workspace to the spawner and names it for the approver', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-1',
      result: 'ok',
      workspaceCwd: '/canonical/other repo',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const invocation = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(invocation.getDescription()).toBe(
      '[first-turn] in "/canonical/other repo": do X',
    );
    const blocked = await invocation.execute(signal);
    expect(blocked.error?.message).toContain('requires one-time approval');
    expect(blocked.llmContent).toContain('Prompt not sent');
    expect(blocked.llmContent).not.toContain('list_sub_sessions');
    expect(spawner).not.toHaveBeenCalled();
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    expect(
      tool.toAutoClassifierInput({ prompt: 'do X', workspace: '/repos/b' }),
    ).toMatchObject({ workspace: '/repos/b' });
    const res = await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
    expect((await invocation.execute(signal)).error?.message).toContain(
      'requires one-time approval',
    );
    expect(spawner).toHaveBeenCalledOnce();
    expect(res.returnDisplay).toContain(
      'qwen-session://sub-1?workspace=%2Fcanonical%2Fother+repo)',
    );
  });

  it('requires one-shot approval only for an explicit workspace', async () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const signal = new AbortController().signal;
    const remote = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    const local = tool.build({ prompt: 'do X' });

    expect(remote.requiresUserInteraction?.()).toBe(true);
    expect(await remote.getConfirmationDetails(signal)).toMatchObject({
      type: 'exec',
      title: '[first-turn] in "/canonical/other repo": do X',
      command: 'do X',
      hideAlwaysAllow: true,
      permissionRules: [],
    });
    expect(await remote.getDefaultPermission()).toBe('ask');
    expect(local.requiresUserInteraction?.()).toBe(false);
    expect(await local.getConfirmationDetails(signal)).toMatchObject({
      type: 'info',
    });
  });

  it.each([
    ApprovalMode.DEFAULT,
    ApprovalMode.AUTO_EDIT,
    ApprovalMode.AUTO,
    ApprovalMode.YOLO,
  ])(
    'treats an explicit current workspace like an omitted one in %s mode',
    async (approvalMode) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'sub-1',
        result: 'current result',
      }));
      const invocation = new CreateSubSessionTool(
        makeConfig(spawner, approvalMode, true),
      ).build({ prompt: 'do X', workspace: '/repos/a' });
      await invocation.getDefaultPermission();
      expect(invocation.requiresUserInteraction?.()).toBe(false);
      await expect(
        invocation.getConfirmationDetails(new AbortController().signal),
      ).resolves.toMatchObject({ type: 'info' });
      await expect(
        invocation.execute(new AbortController().signal),
      ).resolves.toMatchObject({
        llmContent: expect.stringContaining('current result'),
      });
      expect(spawner).toHaveBeenCalledWith({
        prompt: 'do X',
        completion: 'first-turn',
        workspace: '/repos/a',
        workspaceGeneration: 'generation-b',
        ...(approvalMode === ApprovalMode.YOLO ? { requiresYolo: true } : {}),
      });
    },
  );

  it('re-evaluates a resolved workspace ask without re-resolving', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => ['create_sub_session(workspace:repo-a)'],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    permissions.initialize();
    const config = makeConfig();
    config.getPermissionManager = () => permissions;
    const resolveWorkspace = vi.fn().mockResolvedValue({
      workspaceId: 'repo-a',
      workspaceCwd: '/canonical/current repo',
      workspaceGeneration: 'generation-a',
      sameWorkspace: true,
    });
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/a',
    });

    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    permissions.removePersistentRule(
      'create_sub_session(workspace:repo-a)',
      'ask',
    );
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(false);
    permissions.addPersistentRule(
      'create_sub_session(workspace:repo-a)',
      'ask',
    );
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    for (const selector of ['/canonical/current repo', 'repo-a']) {
      const denyRule = `create_sub_session(workspace:${selector})`;
      permissions.addPersistentRule(denyRule, 'deny');
      await expect(invocation.getDefaultPermission()).rejects.toThrow('denied');
      permissions.removePersistentRule(denyRule, 'deny');
      await expect(invocation.getDefaultPermission()).resolves.toBe('ask');
    }
    expect(resolveWorkspace).toHaveBeenCalledTimes(1);
  });

  it('requires human approval for an ask added before automatic confirmation', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.AUTO,
    });
    permissions.initialize();
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    permissions.addPersistentRule(
      'create_sub_session(workspace:repo-b)',
      'ask',
    );

    await expect(
      confirmAutomaticReviewOnAllow(config, invocation, signal),
    ).resolves.toBe('requires-human');
    expect(spawner).not.toHaveBeenCalled();
    const confirmation = await invocation.getConfirmationDetails(signal);
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const result = await invocation.execute(signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
  });

  it('rechecks a new workspace ask after automatic confirmation', async () => {
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.AUTO,
    });
    permissions.initialize();
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    await expect(
      confirmAutomaticReviewOnAllow(config, invocation, signal),
    ).resolves.toBe('confirmed');
    permissions.addPersistentRule(
      'create_sub_session(workspace:/canonical/other repo)',
      'ask',
    );

    const result = await invocation.execute(signal);
    expect(result.error?.message).toContain('one-time human approval');
    expect(spawner).not.toHaveBeenCalled();
  });

  it('preserves ordinary current-workspace automatic approval', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-current' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.DEFAULT, true),
    ).build({ prompt: 'summarize', workspace: '/repos/a' });
    const signal = new AbortController().signal;
    await invocation.getDefaultPermission(signal);
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(confirmation.onAutoConfirm).toBeTypeOf('function');
    await confirmation.onAutoConfirm?.(ApprovalMode.DEFAULT);

    const result = await invocation.execute(signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'summarize',
      completion: 'first-turn',
      workspace: '/repos/a',
      workspaceGeneration: 'generation-b',
    });
  });

  it('requires AUTO review only for a named remote workspace', async () => {
    const tool = new CreateSubSessionTool(
      makeConfig(undefined, ApprovalMode.AUTO),
    );
    const remote = tool.build({ prompt: 'do X', workspace: '/repos/b' });
    await remote.getDefaultPermission();
    expect(remote.requiresAutoReviewOnAllow?.()).toBe(true);

    const current = new CreateSubSessionTool(
      makeConfig(undefined, ApprovalMode.AUTO, true),
    ).build({ prompt: 'do X', workspace: '/repos/a' });
    await current.getDefaultPermission();
    expect(current.requiresAutoReviewOnAllow?.()).toBe(false);
    expect(tool.build({ prompt: 'do X' }).requiresAutoReviewOnAllow?.()).toBe(
      false,
    );
  });

  it('marks a remote automatic AUTO approval for daemon revalidation', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.AUTO),
    ).build({ prompt: 'do X', workspace: '/repos/b' });
    await invocation.getDefaultPermission();
    await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresAutoMode: true,
    });
  });

  it.each([ApprovalMode.DEFAULT, ApprovalMode.YOLO])(
    'keeps the launcher YOLO guard after a %s permission snapshot',
    async (permissionMode) => {
      const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
      const approvalMode = vi.fn().mockReturnValue(permissionMode);
      const config = makeConfig(spawner);
      config.getApprovalMode = approvalMode;
      const invocation = new CreateSubSessionTool(config).build({
        prompt: 'do X',
        workspace: '/repos/b',
      });
      await invocation.getDefaultPermission();
      const confirmation = await invocation.getConfirmationDetails(
        new AbortController().signal,
      );
      expect(confirmation.onAutoConfirm).toBeDefined();
      approvalMode.mockReturnValue(ApprovalMode.YOLO);
      await confirmation.onAutoConfirm!(ApprovalMode.YOLO);
      await invocation.execute(new AbortController().signal);
      expect(spawner).toHaveBeenCalledWith({
        prompt: 'do X',
        completion: 'first-turn',
        workspace: '/repos/b',
        workspaceGeneration: 'generation-b',
        requiresYolo: true,
      });
    },
  );

  it('keeps an explicitly named current workspace blocked in Plan mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.PLAN, true),
    ).build({ prompt: 'do X', workspace: '/repos/a' });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    await expect(
      invocation.getConfirmationDetails(new AbortController().signal),
    ).resolves.toMatchObject({ type: 'exec' });
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  it('keeps the omitted-selector ordinary flow in Plan mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const invocation = new CreateSubSessionTool(
      makeConfig(spawner, ApprovalMode.PLAN, true),
    ).build({ prompt: 'do X' });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(false);
    await expect(
      invocation.getConfirmationDetails(new AbortController().signal),
    ).resolves.toMatchObject({ type: 'info' });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
    });
  });

  it('does not start workspace resolution for an already-cancelled call', async () => {
    const config = makeConfig();
    const resolveWorkspace = vi.fn();
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const controller = new AbortController();
    controller.abort('stop');
    await expect(
      invocation.getDefaultPermission(controller.signal),
    ).rejects.toThrow('stop');
    expect(resolveWorkspace).not.toHaveBeenCalled();
  });

  it('cancels permission evaluation while the workspace resolver is pending', async () => {
    const spawner = vi.fn();
    const controller = new AbortController();
    const resolveWorkspace = vi.fn(
      () => new Promise<SubSessionWorkspaceBinding>(() => {}),
    );
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    const permissions = invocation.getDefaultPermission(controller.signal);
    await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(
        () => reject(new Error('workspace resolution did not cancel')),
        50,
      );
    });
    controller.abort('cancelled while resolving');

    await expect(Promise.race([permissions, timeout])).rejects.toThrow(
      'cancelled while resolving',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  it.each([undefined, 'kid'])(
    'cancels execution while the workspace resolver is pending (sessionId: %s)',
    async (sessionId) => {
      const spawner = vi.fn();
      const controller = new AbortController();
      const resolveWorkspace = vi.fn(
        () => new Promise<SubSessionWorkspaceBinding>(() => {}),
      );
      const config = makeConfig(spawner);
      config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
      const invocation = new CreateSubSessionTool(config).build({
        prompt: 'do X',
        workspace: '/repos/b',
        ...(sessionId ? { sessionId } : {}),
      });

      const execution = invocation.execute(controller.signal);
      await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(
          () => reject(new Error('workspace resolution did not cancel')),
          50,
        );
      });
      controller.abort('cancelled while resolving');

      const res = await Promise.race([execution, timeout]);
      expect(res).toMatchObject({
        returnDisplay: 'Cancelled',
        interruptedBeforeCompletion: true,
      });
      expect(res.llmContent).toContain(
        sessionId
          ? 'cancelled before sending the follow-up'
          : 'cancelled before it started. No sub-session was created.',
      );
      expect(res.llmContent).not.toContain('Dispatch outcome unknown');
      expect(res.llmContent).not.toContain('list_sub_sessions');
      expect(spawner).not.toHaveBeenCalled();
    },
  );

  it('does not retain a destination resolved after cancellation', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-after-cancel',
      result: 'ok',
    }));
    const controller = new AbortController();
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    const permissions = invocation.getDefaultPermission(controller.signal);
    await vi.waitFor(() => expect(resolveWorkspace).toHaveBeenCalledOnce());
    controller.abort('cancelled while resolving');
    resolveBinding({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });

    await expect(permissions).rejects.toThrow('cancelled while resolving');
    expect(spawner).not.toHaveBeenCalled();

    resolveWorkspace.mockResolvedValue({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      sameWorkspace: false,
    });
    config.getApprovalMode = () => ApprovalMode.YOLO;
    const retryController = new AbortController();
    await invocation.getDefaultPermission(retryController.signal);
    const confirmation = await invocation.getConfirmationDetails(
      retryController.signal,
    );
    expect(confirmation.onAutoConfirm).toBeTypeOf('function');
    await confirmation.onAutoConfirm?.(ApprovalMode.YOLO);
    const result = await invocation.execute(retryController.signal);

    expect(resolveWorkspace).toHaveBeenCalledTimes(2);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      requiresYolo: true,
    });
  });

  it('does not cache a destination when cancellation follows resolution', async () => {
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    const spawner = vi.fn(async () => ({ sessionId: 'sub-after-cancel' }));
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    config.getApprovalMode = () => ApprovalMode.YOLO;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    const controller = new AbortController();

    const permissions = invocation.getDefaultPermission(controller.signal);
    await Promise.resolve();
    binding.then(() =>
      controller.abort('cancelled after destination resolved'),
    );
    resolveBinding({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });
    await expect(permissions).rejects.toThrow(
      'cancelled after destination resolved',
    );

    resolveWorkspace.mockResolvedValue({
      workspaceId: 'repo-b-id',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      sameWorkspace: false,
    });
    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(resolveWorkspace).toHaveBeenCalledTimes(2);
    expect(spawner).toHaveBeenCalledExactlyOnceWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b-fresh',
      requiresYolo: true,
    });
  });

  it('runs a named workspace without a prompt in YOLO mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1', result: 'ok' }));
    let mode = ApprovalMode.YOLO;
    const config = makeConfig(spawner);
    config.getApprovalMode = () => mode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });

    expect(invocation.requiresUserInteraction?.()).toBe(false);
    expect((await invocation.execute(new AbortController().signal)).error).toBe(
      undefined,
    );
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresYolo: true,
    });

    // Leaving YOLO before the call runs brings the approval back.
    mode = ApprovalMode.AUTO_EDIT;
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    expect(
      (await invocation.execute(new AbortController().signal)).error?.message,
    ).toContain('requires one-time approval');
    expect(spawner).toHaveBeenCalledOnce();
  });

  it('does not treat switching to AUTO after YOLO approval as classifier approval', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO);
    const approvalMode = vi.fn().mockReturnValue(ApprovalMode.YOLO);
    config.getApprovalMode = approvalMode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    approvalMode.mockReturnValue(ApprovalMode.AUTO);
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  it('rejects an automatic approval when the mode changes before execution', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    await confirmation.onAutoConfirm!(ApprovalMode.AUTO);
    config.getApprovalMode = () => ApprovalMode.DEFAULT;

    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.toMatchObject({
      error: {
        message:
          'Sub-session creation: Prompt not sent. Approval mode changed before execution. Please retry.',
        type: 'execution_denied',
      },
    });
    expect(spawner).not.toHaveBeenCalled();
  });

  it('lets a human confirmation override an earlier automatic grant', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.AUTO);
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    await confirmation.onAutoConfirm!(ApprovalMode.AUTO);
    config.getApprovalMode = () => ApprovalMode.DEFAULT;
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    const result = await invocation.execute(new AbortController().signal);
    expect(result.error).toBeUndefined();
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
    });
  });

  it('supports switching from AUTO to YOLO before execution', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const approvalMode = vi.fn().mockReturnValue(ApprovalMode.AUTO);
    const config = makeConfig(spawner);
    config.getApprovalMode = approvalMode;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/b',
    });
    await invocation.getDefaultPermission();
    approvalMode.mockReturnValue(ApprovalMode.YOLO);
    await expect(
      invocation.execute(new AbortController().signal),
    ).resolves.not.toMatchObject({
      error: { message: expect.stringContaining('one-time approval') },
    });
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      requiresYolo: true,
    });
  });

  it('requires approval if YOLO ends while the named workspace resolves', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    let resolveBinding!: (value: SubSessionWorkspaceBinding) => void;
    const binding = new Promise<SubSessionWorkspaceBinding>((resolve) => {
      resolveBinding = resolve;
    });
    const resolveWorkspace = vi.fn(() => binding);
    let mode = ApprovalMode.YOLO;
    const config = makeConfig(spawner);
    config.getApprovalMode = () => mode;
    config.getSubSessionWorkspaceResolver = () => resolveWorkspace;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });

    const result = invocation.execute(new AbortController().signal);
    expect(resolveWorkspace).toHaveBeenCalledOnce();
    mode = ApprovalMode.DEFAULT;
    resolveBinding({
      workspaceId: 'repo-b',
      workspaceCwd: '/repos/b',
      workspaceGeneration: 'generation-b',
      sameWorkspace: false,
    });

    expect((await result).error?.message).toContain(
      'requires one-time approval',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  it('applies destination deny rules in YOLO mode', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO);
    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.YOLO,
    });
    permissionManager.initialize();
    permissionManager.addSessionDenyRule(
      'CreateSubSession(workspace:/canonical/other repo)',
    );
    config.getPermissionManager = () => permissionManager;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });

    expect(
      (await invocation.execute(new AbortController().signal)).error?.message,
    ).toContain('denied by permission rules');
    expect(spawner).not.toHaveBeenCalled();
  });

  it('honors a destination deny rule added while approval is pending', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner);
    const permissionManager = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => [],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.DEFAULT,
    });
    permissionManager.initialize();
    config.getPermissionManager = () => permissionManager;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'summarize',
      workspace: 'repo-b',
    });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    permissionManager.addSessionDenyRule(
      'CreateSubSession(workspace:/canonical/other repo)',
    );
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);

    expect((await invocation.execute(signal)).error?.message).toContain(
      'denied by permission rules',
    );
    expect(spawner).not.toHaveBeenCalled();
  });

  it('sends a follow-up to an earlier sub-session and words the result as one', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'kid', result: 'done' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const invocation = tool.build({
      prompt: 'and now?',
      sessionId: 'kid',
      workspace: '/repos/b',
    });
    const signal = new AbortController().signal;
    const confirmation = await invocation.getConfirmationDetails(signal);
    expect(invocation.getDescription()).toBe(
      '[first-turn] to "kid" in "/canonical/other repo": and now?',
    );
    // The approver sees which session the prompt goes to.
    expect(confirmation).toMatchObject({
      approvalText: expect.stringContaining('Session: "kid"'),
    });
    await confirmation!.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    const res = await invocation.execute(signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'and now?',
      completion: 'first-turn',
      workspace: '/repos/b',
      workspaceGeneration: 'generation-b',
      sessionId: 'kid',
    });
    expect(res.llmContent).toContain('result');
    expect(res.llmContent).not.toContain('first-turn result');
    const sent = await tool
      .build({ prompt: 'p', sessionId: 'kid', completion: 'sent' })
      .execute(new AbortController().signal);
    expect(sent.llmContent).toContain('accepted the prompt into its queue');
    expect(sent.returnDisplay).toMatch(/ queued$/);
    expect(() => tool.build({ prompt: 'p', sessionId: 'a\nb' })).toThrow(
      /sessionId/,
    );
    expect(() =>
      tool.build({ prompt: 'p', sessionId: 'kid', model: 'm1' }),
    ).toThrow(/cannot be combined/);
    expect(() =>
      tool.build({ prompt: 'p', sessionId: 'kid', name: 'n' }),
    ).toThrow(/cannot be combined/);
    expect(() =>
      tool.build({
        prompt: 'p',
        sessionId: 'kid',
        reasoningEffort: 'high',
      }),
    ).toThrow(/cannot be combined/);
    for (const detail of [
      'not yours',
      'The destination worktree changed. Retry the follow-up.',
    ]) {
      spawner.mockRejectedValueOnce(new Error(detail));
      const refused = await tool
        .build({ prompt: 'p', sessionId: 'kid' })
        .execute(new AbortController().signal);
      const summary = `Follow-up to kid: Dispatch outcome unknown. Diagnostic only: "${detail}". Do not retry before verifying dispatch.`;
      expect(refused.returnDisplay).toBe(summary);
      expect(refused.llmContent).toContain(
        `${summary}\nFirst use list_sub_sessions`,
      );
      expect(refused.error?.message).toBe(refused.llmContent);
      expect(refused.llmContent).not.toContain('taskId: kid');
    }
  });

  it('rejects an empty or unsafe workspace at validation', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    expect(() => tool.build({ prompt: 'do X', workspace: ' ' })).toThrow(
      /workspace/,
    );
    expect(() => tool.build({ prompt: 'do X', workspace: 'a\nb' })).toThrow(
      /control characters/,
    );
  });

  it('does not label a same-workspace human approval as an automatic YOLO waiver', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-1' }));
    const config = makeConfig(spawner, ApprovalMode.YOLO, true);
    const permissions = new PermissionManager({
      getPermissionsAllow: () => [],
      getPermissionsAsk: () => ['create_sub_session(workspace:repo-b)'],
      getPermissionsDeny: () => [],
      getApprovalMode: () => ApprovalMode.YOLO,
    });
    permissions.initialize();
    config.getPermissionManager = () => permissions;
    const invocation = new CreateSubSessionTool(config).build({
      prompt: 'do X',
      workspace: '/repos/a',
    });
    await invocation.getDefaultPermission();
    expect(invocation.requiresUserInteraction?.()).toBe(true);
    const confirmation = await invocation.getConfirmationDetails(
      new AbortController().signal,
    );
    expect(confirmation).toMatchObject({ type: 'info' });
    await confirmation.onConfirm(ToolConfirmationOutcome.ProceedOnce);
    await invocation.execute(new AbortController().signal);
    expect(spawner).toHaveBeenCalledWith({
      prompt: 'do X',
      completion: 'first-turn',
      workspace: '/repos/a',
      workspaceGeneration: 'generation-b',
    });
  });

  it('defaults to ask permission so delegated prompts face classifier review', async () => {
    const tool = new CreateSubSessionTool(makeConfig());
    const invocation = tool.build({ prompt: 'do X' });
    expect(await invocation.getDefaultPermission()).toBe('ask');
  });

  it('reports daemon-only when no spawner is wired (interactive / headless)', async () => {
    const tool = new CreateSubSessionTool(makeConfig(undefined));
    const res = await tool
      .build({ prompt: 'do X' })
      .execute(new AbortController().signal);
    expect(res.error?.message).toMatch(/^Prompt not sent\. /);
    expect(res.error?.message).toContain('qwen serve');
    expect(res.error?.message.match(/Prompt not sent\./g)).toHaveLength(1);
    expect(res.llmContent).toBe(res.error?.message);
    expect(res.returnDisplay).toContain('daemon-only');
  });

  it('reports an unsent prompt once when the workspace resolver is missing', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'kid' }));
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => undefined;
    const res = await new CreateSubSessionTool(config)
      .build({ prompt: 'x', workspace: 'repo-b' })
      .execute(new AbortController().signal);
    expect(spawner).not.toHaveBeenCalled();
    expect(res.error?.message.match(/Prompt not sent\./g)).toHaveLength(1);
    expect(res.llmContent).toBe(res.error?.message);
  });

  it('reports a follow-up as unsent when the workspace resolver is missing', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'kid' }));
    const config = makeConfig(spawner);
    config.getSubSessionWorkspaceResolver = () => undefined;
    const res = await new CreateSubSessionTool(config)
      .build({ prompt: 'x', workspace: 'repo-b', sessionId: 'kid' })
      .execute(new AbortController().signal);
    expect(spawner).not.toHaveBeenCalled();
    expect(res.error?.message).toMatch(/^Follow-up to kid: Prompt not sent\. /);
    expect(res.error?.message.match(/Prompt not sent\./g)).toHaveLength(1);
    expect(res.llmContent).toBe(res.error?.message);
    expect(res.llmContent).not.toContain('list_sub_sessions');
  });

  it('first-turn (default): passes trimmed params to the spawner and returns its result', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-1',
      result: 'the answer',
      stopReason: 'end_turn',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({
        prompt: '  summarize  ',
        model: 'm1',
        reasoningEffort: 'low',
        name: 'digest',
      })
      .execute(new AbortController().signal);

    expect(spawner).toHaveBeenCalledWith({
      prompt: 'summarize',
      completion: 'first-turn',
      model: 'm1',
      reasoningEffort: 'low',
      name: 'digest',
    });
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('the answer');
    expect(res.llmContent).toMatch(/^taskId: sub-1$/m);
  });

  it('sent: returns immediately with the session id, not a result', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-2', taskId: 't2' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'go', completion: 'sent', reasoningEffort: 'high' })
      .execute(new AbortController().signal);

    expect(spawner).toHaveBeenCalledWith({
      prompt: 'go',
      completion: 'sent',
      reasoningEffort: 'high',
    });
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('sub-2');
    expect(res.llmContent).toMatch(/^taskId: t2$/m);
    expect(res.llmContent).toMatch(/did not wait/i);
    expect(res.returnDisplay).toBe('[sub-2](qwen-session://sub-2) started');
  });

  it('notifyOnCompletion: asks for a notice and tells the model not to wait', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-2' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const run = (notifyOnCompletion: boolean) =>
      tool
        .build({ prompt: 'go', completion: 'sent', notifyOnCompletion })
        .execute(new AbortController().signal);

    const asked = await run(true);
    expect(spawner).toHaveBeenLastCalledWith({
      prompt: 'go',
      completion: 'sent',
      notifyOnCompletion: true,
    });
    expect(asked.llmContent).toContain('You will be told when it ends');

    const plain = await run(false);
    expect(spawner).toHaveBeenLastCalledWith({
      prompt: 'go',
      completion: 'sent',
    });
    expect(plain.llmContent).not.toContain('You will be told');
  });

  it('notifyOnCompletion: needs completion "sent" and reaches the classifier', () => {
    const tool = new CreateSubSessionTool(makeConfig());
    for (const extra of [{}, { completion: 'first-turn' as const }]) {
      expect(() =>
        tool.build({ prompt: 'go', notifyOnCompletion: true, ...extra }),
      ).toThrow(/"notifyOnCompletion" requires completion: "sent"/);
      expect(() =>
        tool.build({ prompt: 'go', notifyOnCompletion: false, ...extra }),
      ).not.toThrow();
    }
    expect(
      tool.toAutoClassifierInput({
        prompt: 'go',
        completion: 'sent',
        notifyOnCompletion: true,
      }),
    ).toEqual({ prompt: 'go', completion: 'sent', notifyOnCompletion: true });
  });

  it('reports a completed-but-empty first turn without an error', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-3',
      result: '',
      stopReason: 'end_turn',
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('no text output');
  });

  it.each(['', 'partial answer'])(
    'reports a timed-out follow-up with partial output %j',
    async (result) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'sub-3',
        result,
        stopReason: 'timeout',
      }));
      const res = await new CreateSubSessionTool(makeConfig(spawner))
        .build({ prompt: 'summarize', sessionId: 'sub-3' })
        .execute(new AbortController().signal);

      expect(res.returnDisplay).toBe('[sub-3](qwen-session://sub-3) timed out');
      expect(res.llmContent).toBe(
        'Timed out waiting for [sub-3](qwen-session://sub-3). The original prompt may still be queued or running.\n' +
          'First use list_sub_sessions in this session to match the request, then check the matching taskId with wait_sub_sessions ({"taskIds":["<matching-taskId>"],"timeoutMs":0}). ' +
          'A missing or unavailable result does not prove the prompt was not sent. Do not resend while uncertain. Using sessionId sends a new follow-up, not a status query.' +
          (result ? `\n\nPartial output:\n\n${result}` : ''),
      );
    },
  );

  it.each(['', 'partial answer'])(
    'reports a timed-out first turn with partial output %j',
    async (result) => {
      const spawner = vi.fn(async () => ({
        sessionId: 'sub-3',
        result,
        stopReason: 'timeout',
      }));
      const res = await new CreateSubSessionTool(makeConfig(spawner))
        .build({ prompt: 'summarize' })
        .execute(new AbortController().signal);

      expect(res.returnDisplay).toBe('[sub-3](qwen-session://sub-3) timed out');
      expect(res.llmContent).toBe(
        'Timed out waiting for the first turn of [sub-3](qwen-session://sub-3). It may still be running.\ntaskId: sub-3\n' +
          'First take a wait_sub_sessions snapshot with {"taskIds":["sub-3"],"timeoutMs":0}. ' +
          'A missing or unavailable result does not prove the prompt was not sent. Do not resend while uncertain. Using sessionId sends a new follow-up, not a status query.' +
          (result ? `\n\nPartial output:\n\n${result}` : ''),
      );
    },
  );

  it('prefers an explicit taskId for a timed-out fresh first turn', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-3',
      taskId: 'sub-3:turn',
      stopReason: 'timeout',
    }));
    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'summarize' })
      .execute(new AbortController().signal);

    expect(res.llmContent).toContain('taskId: sub-3:turn');
    expect(res.llmContent).toContain(
      'wait_sub_sessions snapshot with {"taskIds":["sub-3:turn"],"timeoutMs":0}',
    );
    expect(res.llmContent).not.toContain('taskId: sub-3\n');
  });

  it('first-turn: warns when the parent link is live-only (parentSessionPersisted:false)', async () => {
    // The daemon reported the parent lineage was NOT durably written — surface
    // the degraded link so the caller knows it won't survive a daemon restart.
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-9',
      result: 'the answer',
      stopReason: 'end_turn',
      parentSessionPersisted: false,
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('live-only');
    expect(res.llmContent).toContain('will not survive a daemon restart');
  });

  it('sent: warns when the parent link is live-only (parentSessionPersisted:false)', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'sub-10',
      parentSessionPersisted: false,
    }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'go', completion: 'sent' })
      .execute(new AbortController().signal);
    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('live-only');
    expect(res.llmContent).toContain('will not survive a daemon restart');
  });

  it('does NOT warn about the parent link when it persisted (or is unreported)', async () => {
    // parentSessionPersisted:true → durable link, no warning.
    const persisted = vi.fn(async () => ({
      sessionId: 'sub-11',
      result: 'ok',
      stopReason: 'end_turn',
      parentSessionPersisted: true,
    }));
    const okRes = await new CreateSubSessionTool(makeConfig(persisted))
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(okRes.llmContent).not.toContain('live-only');

    // Field absent (no parent, or a non-reporting path) → also no warning.
    const unreported = vi.fn(async () => ({
      sessionId: 'sub-12',
      result: 'ok',
      stopReason: 'end_turn',
    }));
    const unreportedRes = await new CreateSubSessionTool(makeConfig(unreported))
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(unreportedRes.llmContent).not.toContain('live-only');
  });

  it('checks the timed-out follow-up task, not the original session task', async () => {
    const spawner = vi.fn(async () => ({
      sessionId: 'kid',
      taskId: 'kid:turn',
      stopReason: 'timeout',
    }));
    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x', sessionId: 'kid' })
      .execute(new AbortController().signal);
    expect(res.llmContent).toContain('taskId: kid:turn');
    expect(res.llmContent).toContain(
      'wait_sub_sessions snapshot with {"taskIds":["kid:turn"],"timeoutMs":0}',
    );
    expect(res.llmContent).not.toContain('list_sub_sessions');
    expect(spawner).toHaveBeenCalledOnce();
  });

  it('surfaces a spawner error as a tool error', async () => {
    const spawner = vi.fn(async () => {
      throw new Error('spawn boom');
    });
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    const res = await tool
      .build({ prompt: 'x' })
      .execute(new AbortController().signal);
    expect(res.error?.message).toContain(
      'Dispatch outcome unknown. Diagnostic only: "spawn boom". Do not retry before verifying dispatch.',
    );
    expect(res.error?.message).toContain('First use list_sub_sessions');
    expect(res.llmContent).toBe(res.error?.message);
    expect(spawner).toHaveBeenCalledOnce();
  });

  it('returns as soon as the turn is cancelled, without waiting for the spawn', async () => {
    // Session.ts awaits execute() without racing the abort, so a tool that
    // ignores its signal pins the caller's tool loop until the daemon's
    // 5-minute first-turn ceiling. This spawner never settles.
    let rejectSpawn!: (err: Error) => void;
    const spawner = vi.fn(
      () =>
        new Promise<{ sessionId: string }>((_, reject) => {
          rejectSpawn = reject;
        }),
    );
    const ac = new AbortController();
    const tool = new CreateSubSessionTool(makeConfig(spawner));

    const settled = tool.build({ prompt: 'x' }).execute(ac.signal);
    ac.abort();
    const res = await settled;

    expect(res.returnDisplay).toBe('Cancelled');
    expect(res.llmContent).toMatch(/cancelled/i);
    // Returned, not thrown: the scheduler must be told the call did not finish.
    expect(res.interruptedBeforeCompletion).toBe(true);
    // The sub-session is NOT cancelled — it has no abort seam — so the tool
    // must say so rather than implying the work was undone.
    expect(res.llmContent).toMatch(/runs independently|not cancelled/i);
    expect(res.llmContent).toContain(
      'Dispatch outcome unknown. First use list_sub_sessions',
    );
    // The abandoned spawn must not raise an unhandled rejection.
    rejectSpawn(new Error('late failure nobody is listening for'));
    await new Promise((r) => setTimeout(r, 0));
  });

  it('never calls the spawner when the signal is already aborted', async () => {
    // The abort must be checked BEFORE the spawn starts. Passing `spawner(…)`
    // as an argument evaluates it first, so a pre-cancelled turn would still
    // create a sub-session on the daemon (and consume its concurrency slot)
    // before reporting itself cancelled.
    const spawner = vi.fn(async () => ({ sessionId: 'sub-should-not-exist' }));
    const ac = new AbortController();
    ac.abort();

    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x' })
      .execute(ac.signal);

    expect(spawner).not.toHaveBeenCalled();
    expect(res.returnDisplay).toBe('Cancelled');
    // Nothing was created, so the message must not hedge.
    expect(res.llmContent).toMatch(/no sub-session was created/i);
    expect(res.llmContent).not.toMatch(/may already have been created/i);
    expect(res.llmContent).not.toContain('Dispatch outcome unknown');
    expect(res.llmContent).not.toContain('list_sub_sessions');
    expect(res.interruptedBeforeCompletion).toBe(true);
  });

  it('does not add dispatch guidance to an already-cancelled follow-up', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'kid' }));
    const ac = new AbortController();
    ac.abort();

    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x', sessionId: 'kid' })
      .execute(ac.signal);

    expect(spawner).not.toHaveBeenCalled();
    expect(res.llmContent).toContain('cancelled before sending the follow-up');
    expect(res.llmContent).not.toContain('Dispatch outcome unknown');
    expect(res.llmContent).not.toContain('list_sub_sessions');
    expect(res.interruptedBeforeCompletion).toBe(true);
  });

  it('reports that a cancelled follow-up may already be queued', async () => {
    const spawner: SubSessionSpawner = () => new Promise(() => {});
    const ac = new AbortController();
    const result = new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x', sessionId: 'kid' })
      .execute(ac.signal);
    ac.abort();

    await expect(result).resolves.toMatchObject({
      llmContent: expect.stringContaining(
        'follow-up prompt may already be queued',
      ),
      interruptedBeforeCompletion: true,
    });
    const resolved = await result;
    expect(resolved.llmContent).toContain(
      'Dispatch outcome unknown. First use list_sub_sessions',
    );
    expect(resolved.llmContent).not.toContain('taskId: kid');
  });

  it('does not report cancellation when the spawn wins the race', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-7', result: 'done' }));
    const ac = new AbortController();
    const res = await new CreateSubSessionTool(makeConfig(spawner))
      .build({ prompt: 'x' })
      .execute(ac.signal);
    expect(res.returnDisplay).not.toBe('Cancelled');
    expect(res.llmContent).toContain('done');
  });

  it('rejects a prompt over the character limit before reaching the spawner', async () => {
    const spawner = vi.fn(async () => ({ sessionId: 'sub-8' }));
    const tool = new CreateSubSessionTool(makeConfig(spawner));
    expect(() =>
      tool.build({ prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS + 1) }),
    ).toThrow(new RegExp(`${MAX_SUB_SESSION_PROMPT_CHARS}`));
    expect(spawner).not.toHaveBeenCalled();
    // The boundary itself is accepted.
    expect(() =>
      tool.build({ prompt: 'x'.repeat(MAX_SUB_SESSION_PROMPT_CHARS) }),
    ).not.toThrow();
  });
});
