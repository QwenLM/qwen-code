/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { DAEMON_SCHEDULED_TASKS_META_KEY } from '@qwen-code/acp-protocol/child/meta-keys.js';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  customContextContext,
  type Config,
  type CronManager,
  type ToolUseContext,
} from '@qwen-code/core';
import {
  CRON_CREATE_TOOL_NAME,
  CRON_DELETE_TOOL_NAME,
  CRON_LIST_TOOL_NAME,
  DaemonCronPlugin,
  type DaemonCronHost,
} from './daemon-cron.js';
import {
  disposeCreatedQwenAcpServers,
  setupQwenAcpServer,
} from './qwen-acp-server.test-helpers.js';

afterEach(async () => {
  await disposeCreatedQwenAcpServers();
});

function createFakeCronManager() {
  const sessionTasks: Array<{
    id: string;
    cron: string;
    prompt: string;
    createdAt: number;
    recurring?: boolean;
    permanent?: boolean;
    durable?: boolean;
  }> = [];
  let ensureStartedCalls = 0;
  let seq = 0;

  const manager = {
    tasks: {
      remove(ids: string[]) {
        const set = new Set(ids);
        const before = sessionTasks.length;
        for (let i = sessionTasks.length - 1; i >= 0; i--) {
          if (set.has(sessionTasks[i]!.id)) sessionTasks.splice(i, 1);
        }
        return before - sessionTasks.length;
      },
    },
    getSessionTasks: () => [...sessionTasks],
    addTask: vi.fn(
      async (
        cron: string,
        prompt: string,
        recurring: boolean,
        durable: boolean,
        opts?: { permanent?: boolean },
      ) => {
        seq++;
        const id = `sess-job-${seq}`;
        sessionTasks.push({
          id,
          cron,
          prompt,
          createdAt: Date.now(),
          recurring,
          durable,
          ...(opts?.permanent ? { permanent: true } : {}),
        });
        return id;
      },
    ),
    ensureStarted: vi.fn(() => {
      ensureStartedCalls++;
    }),
  } as unknown as CronManager;

  return {
    manager,
    sessionTasks,
    get ensureStartedCalls() {
      return ensureStartedCalls;
    },
  };
}

function setupPlugin(options?: {
  daemonScheduledTasksEnabled?: boolean;
  trustedParent?: boolean;
  activePromptId?: string;
}) {
  const plugin = new DaemonCronPlugin();
  const fakeCron = createFakeCronManager();
  const config = {
    getSessionId: () => 'sess-1',
    getCronManager: () => fakeCron.manager,
  } as unknown as Config;

  const extMethod =
    vi.fn<
      (
        method: string,
        params: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>
    >();

  const host: DaemonCronHost = {
    isTrustedParent: () => options?.trustedParent ?? true,
    isDaemonScheduledTasksEnabled: () =>
      options?.daemonScheduledTasksEnabled ?? true,
    isLive: (id) => id === 'sess-1',
    getActivePromptId: (id) =>
      id === 'sess-1' ? (options?.activePromptId ?? 'prompt-1') : undefined,
    getSessionConfig: (id) => (id === 'sess-1' ? config : undefined),
  };

  plugin.connect({ extMethod }, host);

  const tools = new Map(plugin.getTools().map((t) => [t.name, t]));
  const ctx = {
    sessionId: 'sess-1',
    config,
    signal: new AbortController().signal,
  } as unknown as ToolUseContext;

  return { plugin, fakeCron, extMethod, tools, ctx };
}

describe('DaemonCronPlugin', () => {
  it('requires ask permission for durable CronCreate while keeping non-durable allowed by default', () => {
    const { plugin } = setupPlugin();
    const checker = plugin.getToolCheckers().get(CRON_CREATE_TOOL_NAME);
    expect(checker).toBeDefined();
    const durableDecision = checker!.check({
      cron: '*/5 * * * *',
      prompt: 'ping',
      durable: true,
    } as Record<string, unknown>);
    expect(durableDecision.kind).toBe('ask');

    const nonDurableDecision = checker!.check({
      cron: '*/5 * * * *',
      prompt: 'ping',
      durable: false,
    } as Record<string, unknown>);
    expect(nonDurableDecision).toEqual({
      kind: 'allow',
      extra: { decisionPoint: 'cron_create_default.allow' },
    });

    const defaultDecision = checker!.check({
      cron: '*/5 * * * *',
      prompt: 'ping',
    } as Record<string, unknown>);
    expect(defaultDecision).toEqual({
      kind: 'allow',
      extra: { decisionPoint: 'cron_create_default.allow' },
    });

    const denyCtx = {
      rulesForTool: {
        toolLevel: {
          deny: {
            localSettings: [
              {
                source: 'localSettings',
                ruleBehavior: 'deny',
                ruleValue: { toolName: CRON_CREATE_TOOL_NAME },
              },
            ],
          },
          ask: {},
          allow: {},
        },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    const deniedDurable = checker!.check(
      { cron: '*/5 * * * *', prompt: 'ping', durable: true },
      denyCtx,
    );
    expect(deniedDurable).toMatchObject({ kind: 'deny' });

    const allowCtx = {
      rulesForTool: {
        toolLevel: {
          deny: {},
          ask: {},
          allow: {
            localSettings: [
              {
                source: 'localSettings',
                ruleBehavior: 'allow',
                ruleValue: { toolName: CRON_CREATE_TOOL_NAME },
              },
            ],
          },
        },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    const allowedDurable = checker!.check(
      { cron: '*/5 * * * *', prompt: 'ping', durable: true },
      allowCtx,
    );
    expect(allowedDurable).toEqual({
      kind: 'allow',
      extra: {
        decisionPoint: 'rule.tool_allow.allow',
        explicitAllow: true,
        fillableByAllow: true,
      },
    });

    const hookAskCtx = {
      rulesForTool: {
        toolLevel: { deny: {}, ask: {}, allow: {} },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
      preToolUseHookVerdict: {
        behavior: 'ask',
        message: 'Hook requires confirmation',
      },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    expect(
      checker!.check({ cron: '*/5 * * * *', prompt: 'ping' }, hookAskCtx),
    ).toMatchObject({
      kind: 'ask',
      extra: { preToolUseHookAsk: true },
      reason: {
        attribution: { type: 'hook', hookName: 'PreToolUse' },
        decisionPoint: 'hook.pre_tool_use.ask',
      },
    });
    const deleteChecker = plugin.getToolCheckers().get(CRON_DELETE_TOOL_NAME)!;
    expect(deleteChecker.check({ id: 'task-1' }, hookAskCtx)).toMatchObject({
      kind: 'ask',
      extra: { preToolUseHookAsk: true },
      reason: {
        attribution: { type: 'hook', hookName: 'PreToolUse' },
        decisionPoint: 'hook.pre_tool_use.ask',
      },
    });

    const managedAskCtx = {
      rulesForTool: {
        toolLevel: { deny: {}, ask: {}, allow: {} },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
      globalRules: { ask: [CRON_CREATE_TOOL_NAME] },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    expect(
      checker!.check(
        { cron: '*/5 * * * *', prompt: 'ping', durable: true },
        managedAskCtx,
      ),
    ).toMatchObject({
      kind: 'ask',
      reason: {
        attribution: { type: 'managedRule' },
        decisionPoint: 'managed.tool.ask',
      },
    });

    const managedWildcardDenyCtx = {
      rulesForTool: {
        toolLevel: { deny: {}, ask: {}, allow: {} },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
      globalRules: { deny: [`${CRON_CREATE_TOOL_NAME}(*)`] },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    expect(
      checker!.check(
        { cron: '*/5 * * * *', prompt: 'ping', durable: false },
        managedWildcardDenyCtx,
      ),
    ).toMatchObject({
      kind: 'deny',
      extra: {
        decisionPoint: 'managed.tool.deny',
        denialReason: {
          attribution: { type: 'managedRule' },
        },
      },
    });

    const managedContentDenyCtx = {
      rulesForTool: {
        toolLevel: { deny: {}, ask: {}, allow: {} },
        toolDetailLevel: { deny: {}, ask: {}, allow: {} },
      },
      globalRules: { deny: [`${CRON_CREATE_TOOL_NAME}(foo)`] },
    } as unknown as Parameters<NonNullable<typeof checker>['check']>[1];
    expect(
      checker!.check(
        { cron: '*/5 * * * *', prompt: 'ping', durable: false },
        managedContentDenyCtx,
      ),
    ).toMatchObject({
      kind: 'allow',
    });
  });

  it('routes durable CronCreate through serve RPC without starting CronManager', async () => {
    const { tools, ctx, extMethod, fakeCron } = setupPlugin();
    extMethod.mockResolvedValueOnce({
      id: 'dur00001',
      cron: '*/5 * * * *',
      recurring: true,
    });

    const tool = tools.get(CRON_CREATE_TOOL_NAME)!;
    const inv = tool.build({
      cron: '*/5 * * * *',
      prompt: 'Check status',
      recurring: true,
      durable: true,
    });
    const res = await inv.executeWithContext!(ctx);

    expect(res.error).toBeUndefined();
    expect(res.llmContent).toContain('dur00001');
    expect(fakeCron.ensureStartedCalls).toBe(0);
    expect(fakeCron.manager.addTask).not.toHaveBeenCalled();
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.createScheduledTask,
      {
        callerSessionId: 'sess-1',
        promptId: 'prompt-1',
        cron: '*/5 * * * *',
        prompt: 'Check status',
        recurring: true,
      },
    );
  });

  it('routes durable sessionMode=current through create-current RPC', async () => {
    const { tools, ctx, extMethod } = setupPlugin();
    extMethod.mockResolvedValueOnce({
      id: 'cur00001',
      cron: '0 9 * * *',
      gate: null,
    });

    const tool = tools.get(CRON_CREATE_TOOL_NAME)!;
    const inv = tool.build({
      cron: '0 9 * * *',
      prompt: 'Morning check',
      recurring: true,
      durable: true,
      sessionMode: 'current',
    });
    const res = await inv.executeWithContext!(ctx);

    expect(res.error).toBeUndefined();
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.createCurrentSessionScheduledTask,
      {
        callerSessionId: 'sess-1',
        promptId: 'prompt-1',
        cron: '0 9 * * *',
        prompt: 'Morning check',
        recurring: true,
      },
    );

    const notReady = setupPlugin({ daemonScheduledTasksEnabled: false });
    const notReadyRes = await notReady.tools.get(CRON_CREATE_TOOL_NAME)!.build({
      cron: '0 9 * * *',
      prompt: 'Morning check',
      recurring: true,
      durable: true,
      sessionMode: 'current',
    }).executeWithContext!(notReady.ctx);
    expect(notReadyRes.error).toBeDefined();
    expect(notReady.extMethod).not.toHaveBeenCalled();
  });

  it('rejects unsupported parameters for durable tasks instead of ignoring them', async () => {
    const { tools, extMethod } = setupPlugin();
    const tool = tools.get(CRON_CREATE_TOOL_NAME)!;

    for (const extra of [
      { maxTurns: 3 },
      { maxCredits: 10 },
      { permanent: true },
      { expiresDays: 30 },
    ]) {
      expect(() =>
        tool.build({
          cron: '*/5 * * * *',
          prompt: 'Check',
          durable: true,
          ...extra,
        }),
      ).toThrow(/do not support/);
    }
    expect(extMethod).not.toHaveBeenCalled();
  });

  it('keeps non-durable CronCreate inside CronManager with full parameter support and customContext', async () => {
    const { tools, ctx, extMethod, fakeCron } = setupPlugin();
    const tool = tools.get(CRON_CREATE_TOOL_NAME)!;
    const inv = tool.build({
      cron: '*/5 * * * *',
      prompt: 'Local loop',
      durable: false,
      maxTurns: 5,
      permanent: true,
    });
    const customContext = { traceId: 'loop-trace-1' };
    const res = await customContextContext.run(customContext, () =>
      inv.executeWithContext!(ctx),
    );

    expect(res.error).toBeUndefined();
    expect(extMethod).not.toHaveBeenCalled();
    expect(fakeCron.ensureStartedCalls).toBe(1);
    expect(fakeCron.sessionTasks).toHaveLength(1);
    expect(fakeCron.manager.addTask).toHaveBeenCalledWith(
      '*/5 * * * *',
      'Local loop',
      true,
      false,
      expect.objectContaining({
        permanent: true,
        maxTurns: 5,
        customContext,
      }),
    );
  });

  it('merges durable and session-only tasks in CronList and deletes by ownership in CronDelete', async () => {
    const { tools, ctx, extMethod, fakeCron } = setupPlugin();
    await fakeCron.manager.addTask('*/10 * * * *', 'Session job', true, false);

    extMethod.mockImplementation(async (method, params) => {
      if (method === SERVE_CONTROL_EXT_METHODS.listScheduledTasks) {
        return {
          tasks: [
            {
              id: 'dur00001',
              cron: '0 9 * * *',
              prompt: 'Durable job',
              recurring: true,
              enabled: true,
              name: 'Daily standup',
            },
          ],
        };
      }
      if (method === SERVE_CONTROL_EXT_METHODS.deleteScheduledTask) {
        return { deleted: params['id'] === 'dur00001' };
      }
      throw new Error(`unexpected method ${method}`);
    });

    const listTool = tools.get(CRON_LIST_TOOL_NAME)!;
    const listRes = await listTool.build({}).executeWithContext!(ctx);
    expect(listRes.error).toBeUndefined();
    expect(listRes.llmContent).toContain('dur00001');
    expect(listRes.llmContent).toContain('sess-job-1');
    expect(listRes.llmContent).toContain('[durable]');
    expect(listRes.llmContent).toContain('[session-only]');

    // Delete session-only task -> does NOT call serve delete RPC.
    const deleteTool = tools.get(CRON_DELETE_TOOL_NAME)!;
    const delSess = await deleteTool.build({ id: 'sess-job-1' })
      .executeWithContext!(ctx);
    expect(delSess.error).toBeUndefined();
    expect(fakeCron.sessionTasks).toHaveLength(0);
    expect(extMethod).not.toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
      expect.anything(),
    );

    // Delete durable task -> calls serve delete RPC.
    const delDur = await deleteTool.build({ id: 'dur00001' })
      .executeWithContext!(ctx);
    expect(delDur.error).toBeUndefined();
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.deleteScheduledTask,
      { callerSessionId: 'sess-1', id: 'dur00001' },
    );

    // Delete missing task -> explicit error.
    const delMissing = await deleteTool.build({ id: 'nope' })
      .executeWithContext!(ctx);
    expect(delMissing.error).toBeDefined();
  });
});

describe('QwenAcpServer daemonScheduledTasks initialize handshake', () => {
  const CAPABILITY_KEY = 'qwen-code/private-parent-capability';

  it('echoes qwen.daemon.scheduledTasks=1 only for a trusted parent that offers it', async () => {
    const trusted = setupQwenAcpServer({ parentCapability: 'secret-cap' });
    const resTrusted = await trusted.server.initialize({
      protocolVersion: 1,
      _meta: {
        [CAPABILITY_KEY]: 'secret-cap',
        [DAEMON_SCHEDULED_TASKS_META_KEY]: 1,
      },
    });
    expect(resTrusted._meta?.[DAEMON_SCHEDULED_TASKS_META_KEY]).toBe(1);

    const wrongCap = setupQwenAcpServer({ parentCapability: 'secret-cap' });
    await expect(
      wrongCap.server.initialize({
        protocolVersion: 1,
        _meta: {
          [CAPABILITY_KEY]: 'wrong-cap',
          [DAEMON_SCHEDULED_TASKS_META_KEY]: 1,
        },
      }),
    ).rejects.toMatchObject({ code: -32602 });

    const directClient = setupQwenAcpServer({ parentCapability: undefined });
    const resDirect = await directClient.server.initialize({
      protocolVersion: 1,
      _meta: {
        [DAEMON_SCHEDULED_TASKS_META_KEY]: 1,
      },
    });
    expect(resDirect._meta?.[DAEMON_SCHEDULED_TASKS_META_KEY]).toBeUndefined();

    const notOffered = setupQwenAcpServer({ parentCapability: 'secret-cap' });
    const resNotOffered = await notOffered.server.initialize({
      protocolVersion: 1,
      _meta: {
        [CAPABILITY_KEY]: 'secret-cap',
      },
    });
    expect(
      resNotOffered._meta?.[DAEMON_SCHEDULED_TASKS_META_KEY],
    ).toBeUndefined();
  });
});
