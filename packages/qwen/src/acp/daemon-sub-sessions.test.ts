/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import type { ToolUseContext } from '@qwen-code/core';
import { describe, expect, it, vi } from 'vitest';
import {
  boundWaitResults,
  CREATE_SUB_SESSION_TOOL_NAME,
  DaemonSubSessionsPlugin,
  extractMentionedSessionIds,
  LIST_SUB_SESSIONS_TOOL_NAME,
  READ_SESSION_TOOL_NAME,
  renderSessionReferenceBlock,
  WAIT_SUB_SESSIONS_TOOL_NAME,
  type DaemonApprovalMode,
  type DaemonSubSessionsHost,
} from './daemon-sub-sessions.js';

const CALLER_ID = '11111111-1111-4111-8111-11111111111a';
const TARGET_ID = '22222222-2222-4222-8222-22222222222b';
const OTHER_ID = '33333333-3333-4333-8333-33333333333c';
const WORKSPACE_GEN = '44444444-4444-4444-8444-44444444444d';

function makePlugin(opts?: {
  trusted?: boolean;
  live?: boolean;
  approvalMode?: DaemonApprovalMode;
  activePromptId?: string;
  extMethod?: ReturnType<typeof vi.fn>;
  readLocalSessionReferencePage?: DaemonSubSessionsHost['readLocalSessionReferencePage'];
}) {
  const extMethod = opts?.extMethod ?? vi.fn(async () => ({}));
  const plugin = new DaemonSubSessionsPlugin();
  plugin.connect(
    { extMethod },
    {
      isTrustedParent: () => opts?.trusted ?? true,
      isLive: () => opts?.live ?? true,
      getActivePromptId: () => opts?.activePromptId ?? 'prompt-1',
      getApprovalMode: () => opts?.approvalMode ?? 'default',
      readLocalSessionReferencePage: opts?.readLocalSessionReferencePage,
    },
  );
  const byName = new Map(plugin.getTools().map((tool) => [tool.name, tool]));
  return { plugin, extMethod, byName };
}

function makeCtx(overrides: Partial<ToolUseContext> = {}): ToolUseContext {
  return {
    signal: new AbortController().signal,
    sessionId: CALLER_ID,
    promptId: 'prompt-1',
    ...overrides,
  };
}

describe('DaemonSubSessionsPlugin', () => {
  it('exposes the 4 sub-session/reference tools and their permission checkers', () => {
    const plugin = new DaemonSubSessionsPlugin();
    expect(plugin.getTools().map((t) => t.name)).toEqual([
      CREATE_SUB_SESSION_TOOL_NAME,
      LIST_SUB_SESSIONS_TOOL_NAME,
      WAIT_SUB_SESSIONS_TOOL_NAME,
      READ_SESSION_TOOL_NAME,
    ]);
    const checkers = plugin.getToolCheckers();
    expect([...checkers.keys()]).toEqual([
      CREATE_SUB_SESSION_TOOL_NAME,
      LIST_SUB_SESSIONS_TOOL_NAME,
      WAIT_SUB_SESSIONS_TOOL_NAME,
      READ_SESSION_TOOL_NAME,
    ]);

    const createChecker = checkers.get(CREATE_SUB_SESSION_TOOL_NAME)!;
    const localCheck = createChecker.check({ prompt: 'do work' }, {} as never);
    expect(localCheck).toMatchObject({
      kind: 'ask',
      extra: { fillableByAllow: true },
    });
    const crossWsCheck = createChecker.check(
      { prompt: 'do work', workspace: '/other/repo' },
      {} as never,
    );
    expect(crossWsCheck).toMatchObject({
      kind: 'ask',
      extra: { fillableByAllow: false },
    });
    expect(
      (crossWsCheck as { suggestions?: unknown }).suggestions,
    ).toBeUndefined();
  });

  it('fails closed when parent capability is not trusted or caller session is not live', async () => {
    const { byName, extMethod } = makePlugin({ trusted: false });
    const createTool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;
    const invocation = createTool.build({ prompt: 'hello' });
    const res = await invocation.executeWithContext!(makeCtx());
    expect(res.error?.message).toContain('only available when running under');
    expect(extMethod).not.toHaveBeenCalled();

    const listTool = byName.get(LIST_SUB_SESSIONS_TOOL_NAME)!;
    const listRes = await listTool.build({}).executeWithContext!(makeCtx());
    expect(listRes.error?.message).toContain('qwen serve');
    expect(extMethod).not.toHaveBeenCalled();

    const { byName: deadByName, extMethod: deadExt } = makePlugin({
      live: false,
    });
    const deadRes = await deadByName
      .get(CREATE_SUB_SESSION_TOOL_NAME)!
      .build({ prompt: 'hello' }).executeWithContext!(makeCtx());
    expect(deadRes.error?.message).toContain('only available when running');
    expect(deadExt).not.toHaveBeenCalled();
  });

  describe('create_sub_session + resolve-sub-session-workspace', () => {
    it('round-trips create-sub-session for first-turn and sent modes', async () => {
      const extMethod = vi.fn(async () => ({
        sessionId: TARGET_ID,
        taskId: 'sub-task-1',
        workspaceCwd: '/work/repo',
        result: 'All tests passed.',
        stopReason: 'end_turn',
        parentSessionPersisted: false,
      }));
      const { byName } = makePlugin({ extMethod });
      const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;

      const firstTurn = await tool.build({
        prompt: 'Run tests',
        name: 'Test Runner',
        model: 'qwen/model-a',
        reasoningEffort: 'high',
        isolation: 'worktree',
        baseRef: 'HEAD~1',
        dependsOnSessionIds: [OTHER_ID],
      }).executeWithContext!(makeCtx());

      expect(extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        {
          callerSessionId: CALLER_ID,
          prompt: 'Run tests',
          completion: 'first-turn',
          name: 'Test Runner',
          model: 'qwen/model-a',
          reasoningEffort: 'high',
          isolation: 'worktree',
          baseRef: 'HEAD~1',
          dependsOnSessionIds: [OTHER_ID],
        },
      );
      expect(firstTurn.error).toBeUndefined();
      expect(firstTurn.llmContent).toContain(
        `[${TARGET_ID.slice(0, 8)}](qwen-session://${TARGET_ID}?workspace=%2Fwork%2Frepo)`,
      );
      expect(firstTurn.llmContent).toContain('taskId: sub-task-1');
      expect(firstTurn.llmContent).toContain('All tests passed.');
      expect(firstTurn.llmContent).toContain(
        'parent-session link could not be persisted',
      );

      extMethod.mockResolvedValueOnce({
        sessionId: TARGET_ID,
        taskId: 'sub-task-2',
      });
      const sent = await tool.build({
        prompt: 'Do async work',
        completion: 'sent',
      }).executeWithContext!(makeCtx());
      expect(sent.llmContent).toContain('did not wait for a result');
      expect(sent.llmContent).toContain('taskId: sub-task-2');
      expect(sent.returnDisplay).toContain('started');
    });

    it('asks for a completion notice and tells the model not to wait', async () => {
      const extMethod = vi.fn(async () => ({ sessionId: TARGET_ID }));
      const { byName } = makePlugin({ extMethod });
      const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;
      const run = (notifyOnCompletion: boolean) =>
        tool.build({ prompt: 'Go', completion: 'sent', notifyOnCompletion })
          .executeWithContext!(makeCtx());

      const asked = await run(true);
      expect(extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        {
          callerSessionId: CALLER_ID,
          prompt: 'Go',
          completion: 'sent',
          notifyOnCompletion: true,
        },
      );
      expect(asked.llmContent).toContain('You will be told when it ends');

      const plain = await run(false);
      expect(extMethod).toHaveBeenLastCalledWith(
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        { callerSessionId: CALLER_ID, prompt: 'Go', completion: 'sent' },
      );
      expect(plain.llmContent).not.toContain('You will be told');
    });

    it('resolves named workspace and forwards workspaceGeneration + requiresAutoMode/requiresYolo', async () => {
      const extMethod = vi.fn(async (method: string) => {
        if (method === SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace) {
          return {
            workspaceId: 'ws-remote',
            workspaceCwd: '/other/repo',
            workspaceGeneration: WORKSPACE_GEN,
            sameWorkspace: false,
          };
        }
        return {
          sessionId: TARGET_ID,
          workspaceCwd: '/other/repo',
          result: 'Done remotely',
          stopReason: 'end_turn',
        };
      });
      const { byName } = makePlugin({ extMethod, approvalMode: 'auto' });
      const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;

      const res = await tool.build({
        prompt: 'Check build',
        workspace: '/other/repo',
        daemon: 'mac-mini',
      }).executeWithContext!(makeCtx());

      expect(extMethod).toHaveBeenNthCalledWith(
        1,
        SERVE_CONTROL_EXT_METHODS.resolveSubSessionWorkspace,
        {
          callerSessionId: CALLER_ID,
          workspace: '/other/repo',
          daemon: 'mac-mini',
        },
      );
      expect(extMethod).toHaveBeenNthCalledWith(
        2,
        SERVE_CONTROL_EXT_METHODS.createSubSession,
        {
          callerSessionId: CALLER_ID,
          prompt: 'Check build',
          completion: 'first-turn',
          workspace: '/other/repo',
          workspaceGeneration: WORKSPACE_GEN,
          daemon: 'mac-mini',
          requiresAutoMode: true,
        },
      );
      expect(res.llmContent).toContain(
        `qwen-remote-session://mac-mini/${TARGET_ID}?workspace=ws-remote&generation=${WORKSPACE_GEN}`,
      );
      expect(res.llmContent).toContain('Done remotely');
    });

    it('blocks named workspaces in Plan mode before permission and unwraps RPC data.details on errors', async () => {
      const { byName: planTools, extMethod: planExt } = makePlugin({
        approvalMode: 'plan',
      });
      const planInvocation = planTools
        .get(CREATE_SUB_SESSION_TOOL_NAME)!
        .build({ prompt: 'Inspect', workspace: '/other/repo' });
      const preCheck =
        await planInvocation.validateBeforePermission!(makeCtx());
      expect(preCheck?.error?.message).toContain('Plan mode');
      const planRes = await planInvocation.executeWithContext!(makeCtx());
      expect(planRes.error?.message).toContain('Plan mode');
      expect(planExt).not.toHaveBeenCalled();

      const errExt = vi.fn(async () => {
        throw { code: -32602, data: { details: 'Workspace is untrusted' } };
      });
      const { byName } = makePlugin({ extMethod: errExt });
      const errRes = await byName
        .get(CREATE_SUB_SESSION_TOOL_NAME)!
        .build({ prompt: 'Hi' }).executeWithContext!(makeCtx());
      expect(errRes.error?.message).toBe('Workspace is untrusted');
    });

    it('validates parameter combinations at build time', () => {
      const { byName } = makePlugin();
      const tool = byName.get(CREATE_SUB_SESSION_TOOL_NAME)!;

      expect(() => tool.build({ prompt: '   ' })).toThrow();
      expect(() =>
        tool.build({ prompt: 'hi', notifyOnCompletion: true }),
      ).toThrow(/"notifyOnCompletion" requires completion: "sent"/);
      expect(() => tool.build({ prompt: 'hi', daemon: 'peer-a' })).toThrow(
        /requires "workspace"/,
      );
      expect(() =>
        tool.build({ prompt: 'hi', baseRef: '--evil', isolation: 'worktree' }),
      ).toThrow(/baseRef/);
      expect(() =>
        tool.build({
          prompt: 'hi',
          isolation: 'worktree',
          baseRef: 'HEAD',
          baseSessionId: OTHER_ID,
        }),
      ).toThrow(/mutually exclusive/);
      expect(() =>
        tool.build({
          prompt: 'hi',
          sessionId: TARGET_ID,
          reasoningEffort: 'high',
        }),
      ).toThrow(/cannot be combined/);
    });
  });

  describe('list_sub_sessions + wait_sub_sessions + cancel-sub-session-query', () => {
    it('round-trips query-sub-sessions for list and wait', async () => {
      const extMethod = vi.fn(
        async (_method: string, params: Record<string, unknown>) => {
          if (params['taskIds']) {
            return {
              tasks: [
                {
                  taskId: 'sub-1',
                  status: 'completed',
                  result: 'final answer',
                },
              ],
              timedOut: false,
            };
          }
          return {
            tasks: [{ taskId: 'sub-1', status: 'running' }],
          };
        },
      );
      const { byName } = makePlugin({ extMethod });

      const listRes = await byName.get(LIST_SUB_SESSIONS_TOOL_NAME)!.build({})
        .executeWithContext!(makeCtx());
      expect(extMethod).toHaveBeenNthCalledWith(
        1,
        SERVE_CONTROL_EXT_METHODS.querySubSessions,
        {
          callerSessionId: CALLER_ID,
          requestId: expect.any(String),
        },
      );
      expect(JSON.parse(String(listRes.llmContent))).toEqual({
        tasks: [{ taskId: 'sub-1', status: 'running' }],
      });

      const waitRes = await byName
        .get(WAIT_SUB_SESSIONS_TOOL_NAME)!
        .build({ taskIds: ['sub-1'], mode: 'any', timeoutMs: 5_000 })
        .executeWithContext!(makeCtx());
      expect(extMethod).toHaveBeenNthCalledWith(
        2,
        SERVE_CONTROL_EXT_METHODS.querySubSessions,
        {
          callerSessionId: CALLER_ID,
          requestId: expect.any(String),
          taskIds: ['sub-1'],
          mode: 'any',
          timeoutMs: 5_000,
        },
      );
      expect(JSON.parse(String(waitRes.llmContent))).toEqual({
        tasks: [
          { taskId: 'sub-1', status: 'completed', result: 'final answer' },
        ],
        timedOut: false,
      });
      expect(waitRes.returnDisplay).toBe('sub-1: completed\n1 result(s)');
    });

    it('sends cancel-sub-session-query with matching requestId when aborted', async () => {
      let capturedRequestId: string | undefined;
      const extMethod = vi.fn(
        (method: string, params: Record<string, unknown>) => {
          if (method === SERVE_CONTROL_EXT_METHODS.querySubSessions) {
            capturedRequestId = params['requestId'] as string;
            return new Promise<Record<string, unknown>>(() => {});
          }
          return Promise.resolve({});
        },
      );
      const { byName } = makePlugin({ extMethod });
      const ac = new AbortController();

      const pending = byName
        .get(WAIT_SUB_SESSIONS_TOOL_NAME)!
        .build({ taskIds: ['sub-1'] }).executeWithContext!(
        makeCtx({ signal: ac.signal }),
      );

      await Promise.resolve();
      ac.abort(new Error('user cancelled'));
      await expect(pending).rejects.toThrow('user cancelled');

      expect(capturedRequestId).toBeTruthy();
      expect(extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.cancelSubSessionQuery,
        {
          callerSessionId: CALLER_ID,
          requestId: capturedRequestId,
        },
      );
    });

    it('bounds oversized wait snapshots while preserving valid JSON and tail text', () => {
      const longResult = `${'A'.repeat(20_000)}TAIL_MARKER`;
      const bounded = boundWaitResults(
        {
          tasks: [
            { taskId: 'short', status: 'completed', result: 'ok' },
            { taskId: 'long', status: 'completed', result: longResult },
          ],
        },
        4_000,
      );
      const serialized = JSON.stringify(bounded);
      expect(serialized.length).toBeLessThanOrEqual(4_000);
      const tasks = bounded['tasks'] as Array<Record<string, unknown>>;
      expect(tasks[0]!['result']).toBe('ok');
      expect(tasks[0]!['resultTruncated']).toBeUndefined();
      expect(tasks[1]!['resultTruncated']).toBe(true);
      expect(String(tasks[1]!['result'])).toContain('...[truncated]...');
      expect(String(tasks[1]!['result'])).toContain('TAIL_MARKER');
    });
  });

  describe('read_session + qwen/control/session-reference', () => {
    it('extracts mentioned session UUIDs excluding self and renders reference block', () => {
      const ids = extractMentionedSessionIds(
        `Check @session:${CALLER_ID} and @session:${TARGET_ID.toUpperCase()} and @session:${OTHER_ID}.`,
        CALLER_ID,
      );
      expect(ids).toEqual([TARGET_ID, OTHER_ID]);
      const block = renderSessionReferenceBlock([
        { sessionId: TARGET_ID, workspaceGeneration: WORKSPACE_GEN },
      ]);
      expect(block).toContain('<qwen:session-references>');
      expect(block).toContain('read_session');
      expect(block).toContain(`"session_id":"${TARGET_ID}"`);
    });

    it('probes cross-workspace reference and reads paginated excerpts only within the authorized turn', async () => {
      const extMethod = vi.fn(
        async (_method: string, params: Record<string, unknown>) => {
          if (!params['workspaceGeneration']) {
            return { workspaceGeneration: WORKSPACE_GEN };
          }
          return {
            text: '{"excerpt":"Assistant: hello","truncated":false}',
            truncated: false,
            nextCursor: 'cursor-2',
          };
        },
      );
      const { plugin, byName } = makePlugin({
        extMethod,
        activePromptId: 'prompt-1',
      });

      const refs = await plugin.preparePromptSessionReferences(
        CALLER_ID,
        'prompt-1',
        `Compare with @session:${TARGET_ID}`,
        async () => false,
      );
      expect(refs).toEqual([
        { sessionId: TARGET_ID, workspaceGeneration: WORKSPACE_GEN },
      ]);
      expect(extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.sessionReference,
        {
          callerSessionId: CALLER_ID,
          promptId: 'prompt-1',
          sessionId: TARGET_ID,
        },
      );

      const readTool = byName.get(READ_SESSION_TOOL_NAME)!;
      const page = await readTool.build({
        session_id: TARGET_ID,
        cursor: 'cursor-1',
      }).executeWithContext!(makeCtx());
      expect(extMethod).toHaveBeenCalledWith(
        SERVE_CONTROL_EXT_METHODS.sessionReference,
        {
          callerSessionId: CALLER_ID,
          promptId: 'prompt-1',
          sessionId: TARGET_ID,
          workspaceGeneration: WORKSPACE_GEN,
          cursor: 'cursor-1',
        },
      );
      expect(page.error).toBeUndefined();
      expect(page.llmContent).toBe(
        '{"excerpt":"Assistant: hello","truncated":false}',
      );

      // Unreferenced session is denied without calling the daemon.
      const unreferenced = await readTool.build({ session_id: OTHER_ID })
        .executeWithContext!(makeCtx());
      expect(unreferenced.error?.message).toContain('unavailable');

      // After the turn clears, the previously authorized session is denied.
      plugin.clearPromptSessionReferences(CALLER_ID, 'prompt-1');
      const expired = await readTool.build({ session_id: TARGET_ID })
        .executeWithContext!(makeCtx());
      expect(expired.error?.message).toContain('unavailable');
    });

    it('uses local reader when referenced session exists in the same workspace', async () => {
      const readLocal = vi.fn(async () => ({
        text: '{"excerpt":"User: local","truncated":false}',
        truncated: false,
      }));
      const { plugin, byName, extMethod } = makePlugin({
        readLocalSessionReferencePage: readLocal,
      });
      const refs = await plugin.preparePromptSessionReferences(
        CALLER_ID,
        'prompt-1',
        `See @session:${TARGET_ID}`,
        async (id) => id === TARGET_ID,
      );
      expect(refs).toEqual([{ sessionId: TARGET_ID }]);
      expect(extMethod).not.toHaveBeenCalled();

      const res = await byName
        .get(READ_SESSION_TOOL_NAME)!
        .build({ session_id: TARGET_ID }).executeWithContext!(makeCtx());
      expect(readLocal).toHaveBeenCalledTimes(1);
      expect(res.llmContent).toBe(
        '{"excerpt":"User: local","truncated":false}',
      );
    });
  });
});
