/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  HOSTED_APPROVAL_TIMEOUT_MS,
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
  hostedActionAllowed,
  hostedApprovalAsks,
  hostedApprovalDefinition,
  parseHostedApprovalSettings,
  readHostedApprovalDefinition,
  parseHostedActionOptions,
  hostedLiveApprovalPoll,
} from './hosted-tool-approval.js';
import {
  HOSTED_WORKSPACE_READ_PROFILE,
  isHostedWorkspaceProfile,
  isHostedWorkspaceReadProfile,
  isHostedWorkspaceSearchProfile,
  isHostedWorkspaceGlobProfile,
  isHostedWorkspaceShellProfile,
} from './hosted-workspace-profiles.js';

describe('Hosted tool approval settings', () => {
  it('defaults to yolo and accepts only the modes a tool turn can ask in', () => {
    expect(parseHostedApprovalSettings(undefined, undefined)).toEqual({
      mode: 'yolo',
      timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
    });
    expect(HOSTED_APPROVAL_TIMEOUT_MS).toBe(600_000);
    expect(parseHostedApprovalSettings('default', 1_000)).toEqual({
      mode: 'default',
      timeoutMs: 1_000,
    });
    expect(parseHostedApprovalSettings('auto-edit', 86_400_000)).toEqual({
      mode: 'auto-edit',
      timeoutMs: 86_400_000,
    });
    expect(parseHostedApprovalSettings('auto', 1000)).toEqual({
      mode: 'auto',
      timeoutMs: 1000,
    });
    for (const mode of ['plan', 'YOLO', 'auto_edit', 1, null])
      expect(parseHostedApprovalSettings(mode, undefined)).toBeUndefined();
    for (const timeout of [999, 86_400_001, 1_000.5, '1000', null]) {
      expect(parseHostedApprovalSettings('default', timeout)).toBeUndefined();
      expect(parseHostedApprovalSettings('yolo', timeout)).toEqual({
        mode: 'yolo',
        timeoutMs: HOSTED_APPROVAL_TIMEOUT_MS,
      });
    }
  });

  it('asks before the tools each mode does not pre-approve', () => {
    const asked = (
      mode: 'yolo' | 'default' | 'auto-edit' | 'auto',
      search = false,
    ) =>
      [
        'read_file',
        'write_file',
        'edit',
        'run_shell_command',
        'glob',
        'todo_write',
      ].filter((tool) =>
        hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool, search),
      );
    expect(asked('yolo')).toEqual([]);
    // Only a profile that supports search pre-approves native glob.
    expect(asked('default')).toEqual([
      'write_file',
      'edit',
      'run_shell_command',
      'glob',
    ]);
    expect(asked('default', true)).toEqual([
      'write_file',
      'edit',
      'run_shell_command',
    ]);
    expect(asked('auto-edit')).toEqual(['run_shell_command', 'glob']);
    expect(asked('auto-edit', true)).toEqual(['run_shell_command']);
    expect(asked('auto')).toEqual(asked('default'));
    expect(asked('auto', true)).toEqual(asked('default', true));
    expect(asked('yolo', true)).toEqual([]);
    for (const mode of ['default', 'auto-edit', 'auto'] as const)
      expect(
        hostedApprovalAsks(
          { mode, timeoutMs: 1_000 },
          `mcp_${'a'.repeat(32)}`,
          true,
        ),
      ).toBe(true);
    for (const mode of ['default', 'auto-edit', 'auto'] as const)
      expect(hostedApprovalAsks({ mode, timeoutMs: 1_000 }, 'new_tool')).toBe(
        true,
      );
    expect(
      hostedApprovalAsks({ mode: 'yolo', timeoutMs: 1_000 }, 'new_tool'),
    ).toBe(false);
  });

  it('never asks before reading the Worker labels already injected', () => {
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo'] as const)
      expect(
        hostedApprovalAsks({ mode, timeoutMs: 1_000 }, 'get_worker_info'),
      ).toBe(false);
  });

  it('never asks before the loop cron list/cancel arm (D5)', () => {
    for (const mode of ['default', 'auto-edit', 'auto', 'yolo'] as const)
      for (const tool of ['cron_list', 'cron_delete'])
        expect(hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool)).toBe(
          false,
        );
  });

  it('retains a persisted human floor through Action parsing and live polling', async () => {
    const options = parseHostedActionOptions(
      Buffer.from(
        JSON.stringify({
          v: 3,
          requestId: 'request',
          turnId: 'turn',
          functionCallId: 'call',
          toolName: 'edit',
          policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
          inputRevision: 1,
          createdAt: 1,
          expiresAt: 1000,
          options: [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ],
          requiresHumanDecision: true,
        }),
      ),
    );
    const publish = vi.fn();
    const session = {
      authority: {
        writesStopped: false,
        action: () => ({ state: 'requested' }),
      },
      resources: { publish },
    } as unknown as import('@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js').ManagedSession;
    await hostedLiveApprovalPoll(
      session,
      new HostedApprovalWaiters(),
      options,
      async () => ({ mode: 'yolo', timeoutMs: 1000 }),
      new AbortController().signal,
    )();
    expect(publish).not.toHaveBeenCalled();
    expect(() =>
      parseHostedActionOptions(
        Buffer.from(
          JSON.stringify({ ...options, requiresHumanDecision: false }),
        ),
      ),
    ).toThrow();
  });

  // #13753 I3: the read profile is a saved Workspace profile with glob and
  // no Shell, so a snapshot child is never asked about either read tool.
  it('pre-approves both read tools on the read profile', () => {
    const profile = HOSTED_WORKSPACE_READ_PROFILE;
    expect(profile).toBe('hosted-workspace-read/1');
    expect(isHostedWorkspaceProfile(profile)).toBe(true);
    expect(isHostedWorkspaceReadProfile(profile)).toBe(true);
    expect(isHostedWorkspaceShellProfile(profile)).toBe(false);
    expect(isHostedWorkspaceReadProfile('hosted-workspace-files/2')).toBe(
      false,
    );
    for (const mode of ['default', 'auto-edit'] as const)
      for (const tool of ['read_file', 'glob'])
        expect(
          hostedApprovalAsks(
            { mode, timeoutMs: 1_000 },
            tool,
            isHostedWorkspaceGlobProfile(profile),
          ),
        ).toBe(false);
    expect(isHostedWorkspaceSearchProfile(profile)).toBe(false);
  });

  it('asks before every team write and never before reading the board', () => {
    for (const mode of ['default', 'auto-edit'] as const) {
      expect(
        [
          'team_create',
          'team_delete',
          'task_create',
          'task_update',
          'task_list',
          'agent',
          'exit_plan_mode',
          'team_plan_approval',
        ].filter((tool) =>
          hostedApprovalAsks({ mode, timeoutMs: 1_000 }, tool),
        ),
      ).toEqual([
        'team_create',
        'team_delete',
        'task_create',
        'task_update',
        'agent',
      ]);
    }
  });

  it('pins only a mode that asks in the Session definition', () => {
    expect(
      hostedApprovalDefinition({ mode: 'yolo', timeoutMs: 5_000 }),
    ).toEqual({});
    expect(
      hostedApprovalDefinition({ mode: 'auto-edit', timeoutMs: 5_000 }),
    ).toEqual({ approvalMode: 'auto-edit', approvalTimeoutMs: 5_000 });
  });

  it('retains a selectable Full Access timeout through a cold definition read', () => {
    const settings = parseHostedApprovalSettings('yolo', 5_000)!;
    expect(settings.timeoutMs).toBe(5_000);
    expect(
      readHostedApprovalDefinition(hostedApprovalDefinition(settings, true)),
    ).toEqual({ mode: 'yolo', timeoutMs: 5_000 });
  });
});

describe('Hosted approval decisions', () => {
  it('recognises allow under the policy revision the Action recorded', () => {
    const decision = (optionId: string, policyRevision: string) =>
      createHash('sha256')
        .update(
          JSON.stringify({ v: 1, optionId, inputRevision: 1, policyRevision }),
        )
        .digest('hex');
    const action = (digest: string) => ({
      requestId: 'tool_approval_1',
      kind: 'permission',
      source: 'tool_call',
      inputRevision: 1,
      optionsRef: null,
      state: 'decided' as const,
      decisionRef: {
        resourceId: 'r',
        kind: 'managed-action-decision',
        schemaVersion: 1,
        byteLength: 1,
        digest,
      },
    });
    const next = 'hosted-tool-approval/2';
    expect(hostedActionAllowed(action(decision('allow', next)), next)).toBe(
      true,
    );
    expect(
      hostedActionAllowed(
        action(decision('allow', next)),
        HOSTED_TOOL_APPROVAL_POLICY,
      ),
    ).toBe(false);
    expect(hostedActionAllowed(action(decision('deny', next)), next)).toBe(
      false,
    );
  });
});

describe('Hosted approval waiters', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('wakes on an answer, an abort or the expiry, and not before', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    const settled: string[] = [];
    const controller = new AbortController();
    const expiresAt = Date.now() + 5_000;
    const answered = waiters
      .wait('a', expiresAt, new AbortController().signal, () => false)
      .then(() => settled.push('a'));
    const aborted = waiters
      .wait('b', expiresAt, controller.signal, () => false)
      .then(() => settled.push('b'));
    const expired = waiters
      .wait('c', expiresAt, new AbortController().signal, () => false)
      .then(() => settled.push('c'));
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).toEqual([]);
    waiters.notify('a');
    await answered;
    controller.abort();
    await aborted;
    expect(settled).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(1);
    await expired;
    expect(settled).toEqual(['a', 'b', 'c']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('notices a final Action or a stopped Session on its next check', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let final = false;
    let settled = false;
    const waiting = waiters
      .wait('a', Date.now() + 60_000, new AbortController().signal, () => final)
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    final = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await waiting;
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not wait once the signal has aborted', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    controller.abort();
    let settled = false;
    const waiting = new HostedApprovalWaiters()
      .wait('a', Date.now() + 5_000, controller.signal, () => false)
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    await waiting;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not overlap asynchronous policy polls and propagates a failed read', async () => {
    vi.useFakeTimers();
    let fail!: (error: Error) => void;
    const onPoll = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          fail = reject;
        }),
    );
    const waiting = new HostedApprovalWaiters().wait(
      'policy',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
      onPoll,
    );
    const failure = waiting.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onPoll).toHaveBeenCalledOnce();
    fail(new Error('writer fenced'));
    await expect(failure).resolves.toMatchObject({ message: 'writer fenced' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('parks without resolving and removes every timer and registration', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let settled = false;
    void waiters
      .wait(
        'parked',
        Date.now() + 60_000,
        new AbortController().signal,
        () => false,
      )
      .then(() => {
        settled = true;
      });
    await vi.advanceTimersByTimeAsync(1_000);

    expect(waiters.park('parked')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    waiters.notify('parked');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);
  });

  it('refuses to park while a policy poll is in flight', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    let finish!: () => void;
    void waiters.wait(
      'policy',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(waiters.park('policy')).toBe(false);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(waiters.park('policy')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('refuses to park while a decision is being resolved', () => {
    const waiters = new HostedApprovalWaiters();
    void waiters.wait(
      'decision',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
    );
    waiters.beginResolution('decision');
    expect(waiters.park('decision')).toBe(false);
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(true);
  });

  it('keeps the park mutex until the last overlapping resolution ends', () => {
    const waiters = new HostedApprovalWaiters();
    void waiters.wait(
      'decision',
      Date.now() + 60_000,
      new AbortController().signal,
      () => false,
    );
    waiters.beginResolution('decision');
    waiters.beginResolution('decision');
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(false);
    waiters.endResolution('decision');
    expect(waiters.park('decision')).toBe(true);
  });

  it('does not wait for an Action that is already final', async () => {
    vi.useFakeTimers();
    const waiters = new HostedApprovalWaiters();
    await waiters.wait(
      'a',
      Date.now() + 5_000,
      new AbortController().signal,
      () => true,
    );
    expect(vi.getTimerCount()).toBe(0);
    waiters.notify('a');
  });
});
