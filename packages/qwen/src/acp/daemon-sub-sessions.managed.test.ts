/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { ToolUseContext } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  CREATE_SUB_SESSION_TOOL_NAME,
  DaemonSubSessionsPlugin,
  type DaemonApprovalMode,
} from './daemon-sub-sessions.js';

const CALLER_ID = '11111111-1111-4111-8111-11111111111a';
const GEN = '44444444-4444-4444-8444-44444444444d';

function makePlugin(opts?: {
  approvalMode?: DaemonApprovalMode;
  extMethod?: ReturnType<typeof vi.fn>;
}) {
  const extMethod = opts?.extMethod ?? vi.fn(async () => ({}));
  const plugin = new DaemonSubSessionsPlugin();
  plugin.connect(
    { extMethod },
    {
      isTrustedParent: () => true,
      isLive: () => true,
      getActivePromptId: () => 'prompt-1',
      getApprovalMode: () => opts?.approvalMode ?? 'default',
    },
  );
  const byName = new Map(plugin.getTools().map((tool) => [tool.name, tool]));
  return { plugin, extMethod, byName };
}

function makeCtx(): ToolUseContext {
  return {
    signal: new AbortController().signal,
    sessionId: CALLER_ID,
    promptId: 'prompt-1',
  };
}

describe('DaemonSubSessionsPlugin (packages/qwen child) — managed workspace targets', () => {
  it('validates managed:<workspaceId> syntax and rejects combining managed: with daemon', async () => {
    const extMethod = vi.fn(async () => ({}));
    const { byName } = makePlugin({ extMethod });
    const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;

    for (const bad of ['managed:', 'managed:../escape', 'managed:a/b']) {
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
    expect(extMethod).not.toHaveBeenCalled();
  });

  it('requires one-time approval with Managed workspace description in permission checker', () => {
    const { plugin } = makePlugin();
    const checker = plugin.getToolCheckers().get(CREATE_SUB_SESSION_TOOL_NAME)!;
    const verdict = checker.check(
      { prompt: 'run check', workspace: 'managed:ws_alpha' },
      {} as never,
    );
    expect(verdict).toMatchObject({
      kind: 'ask',
      extra: { fillableByAllow: false },
      reason: {
        message: expect.stringContaining('Managed workspace "ws_alpha"'),
      },
    });
  });

  it('resolves, launches, and formats Managed sub-session results without broken qwen-session:// links', async () => {
    const extMethod = vi.fn(async (method: string) => {
      if (method === SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace) {
        return {
          workspaceId: 'ws_alpha',
          workspaceCwd: 'managed:ws_alpha',
          workspaceGeneration: GEN,
          sameWorkspace: false,
          managedWorkspaceId: 'ws_alpha',
          managedWorkspaceDisplayName: 'Alpha Workspace',
          managedApprovalMode: 'default',
        };
      }
      if (method === SERVE_CONTROL_EXT_METHODS.createSubSession) {
        return {
          sessionId: 'ms_qwen_1',
          taskId: 'ms_qwen_1:mt_qwen_1',
          managedWorkspaceId: 'ws_alpha',
          managedWorkspaceDisplayName: 'Alpha Workspace',
          managedTurnId: 'mt_qwen_1',
          result: 'managed output ok',
          stopReason: 'end_turn',
        };
      }
      return {};
    });

    const { plugin, byName } = makePlugin({
      extMethod,
      approvalMode: 'default',
    });
    const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;

    const input = {
      prompt: 'build project',
      workspace: 'managed:ws_alpha',
      completion: 'first-turn' as const,
    };
    const ctx = { ...makeCtx(), callId: 'call-1' };
    const invocation = tool.build(input);
    await invocation.validateBeforePermission!(ctx);
    const checker = plugin.getToolCheckers().get(CREATE_SUB_SESSION_TOOL_NAME)!;
    const verdict = await checker.check(input, {} as never);
    expect(verdict).toMatchObject({
      reason: {
        message: expect.stringMatching(
          /ws_alpha.*Alpha Workspace.*approval mode default/,
        ),
      },
    });
    const firstTurn = await invocation.executeWithContext!(ctx);
    expect(extMethod).toHaveBeenCalledTimes(2);
    expect(extMethod).toHaveBeenLastCalledWith(
      SERVE_CONTROL_EXT_METHODS.createSubSession,
      expect.objectContaining({ idempotencyKey: 'call-1' }),
    );
    expect(firstTurn.error).toBeUndefined();
    expect(String(firstTurn.llmContent)).toContain('managed output ok');
    expect(String(firstTurn.llmContent)).toContain('Alpha Workspace');
    expect(String(firstTurn.llmContent)).toContain('mt_qwen_1');
    expect(String(firstTurn.llmContent)).not.toContain('qwen-session://');

    const sent = await tool.build({
      prompt: 'async work',
      workspace: 'managed:ws_alpha',
      completion: 'sent',
    }).executeWithContext!(makeCtx());
    expect(sent.error).toBeUndefined();
    expect(String(sent.llmContent)).toContain('ms_qwen_1');
    expect(String(sent.llmContent)).toContain('Alpha Workspace');
    expect(String(sent.llmContent)).not.toContain('qwen-session://');
  });
});
