/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  ALL_CONFIGS,
  DEMO_PIN,
  PLAN_TEST_TIMEOUT_MS,
  hasHookRun,
  hasMcpTool,
  mockHooks,
  mockWorkspaceAndMcp,
  openConfiguredSession,
  readJournal,
  resolveAction,
  resolveNextAction,
  runTool,
  sendPlanPrompt,
  waitForAction,
  waitForTurnSettled,
} from './hosted-harness-session.plan-hooks-mcp.test-helper.js';
import type { Part } from '@google/genai';
import supertest from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HookEventName,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import {
  isHostedActivationHookOwner,
  recordedToolHookFields,
  semanticInputDigest,
} from './hosted-hook-session.js';
import { hostedPublicPlanRefusal } from './hosted-plan-mode.js';

describe('Hosted Harness Plan mode with Hooks and MCP', () => {
  useHostedTextSession();

  afterEach(() => {
    state.wakeDispatch = false;
    state.actionParking = false;
    state.approvalSelections.clear();
    state.wakeStamps.length = 0;
  });

  it.each(ALL_CONFIGS)(
    'enforces Plan read-only policy, reject-keeps-Plan, and approve-restores-mode on %s',
    async (config) => {
      const hasHooks = config === 'hooks' || config === 'hooks-and-mcp';
      const hasMcp =
        config === 'mcp-definition' ||
        config === 'mcp-settings' ||
        config === 'hooks-and-mcp';
      const { executedTools, mcpControls } = mockWorkspaceAndMcp();
      const hookRuns = hasHooks
        ? mockHooks((entry) =>
            entry.event === HookEventName.PreToolUse
              ? {
                  hookSpecificOutput: {
                    hookEventName: HookEventName.PreToolUse,
                    permissionDecision: 'allow',
                  },
                }
              : undefined,
          )
        : [];

      let planDecls: string[] = [];
      let duringPlanMcpDiscover = false;
      let afterRejectDecls: string[] = [];
      let afterApproveDecls: string[] = [];
      let readResult: Part[] = [];
      let blockedResults: Part[] = [];
      let hooksAfterBlocked: typeof hookRuns = [];

      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const turn = toolTurn!;
        planDecls = (await turn.declarations(signal)).map((t) => t.name!);
        duringPlanMcpDiscover = mcpControls.some(
          (op) => op.kind === 'mcp-discover',
        );
        readResult = await runTool(turn, signal, 'read_file', 'c-read', {
          file_path: 'README.md',
        });
        const blockedCalls = [
          {
            name: 'write_file',
            callId: 'c-w1',
            args: { file_path: 'notes.txt', content: 'blocked' },
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          },
          {
            name: 'run_shell_command',
            callId: 'c-sh1',
            args: { command: 'echo blocked' },
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          },
          ...(hasMcp
            ? [
                {
                  name: [...turn.diagnosticMcpToolNames()][0],
                  callId: 'c-mcp1',
                  args: { query: 'status' },
                  isClientInitiated: false,
                  prompt_id: PROMPT_ID,
                },
              ]
            : []),
        ];
        blockedResults = await turn.execute(
          blockedCalls,
          blockedCalls.map((c) => ({
            functionCall: { id: c.callId, name: c.name, args: c.args },
          })),
          'test-model',
          signal,
        );
        hooksAfterBlocked = [...hookRuns];
        await runTool(turn, signal, 'exit_plan_mode', 'c-exit-1', {
          plan: 'Step 1: edit notes.txt',
        });
        afterRejectDecls = (await turn.declarations(signal)).map(
          (t) => t.name!,
        );
        await runTool(turn, signal, 'exit_plan_mode', 'c-exit-2', {
          plan: 'Step 1: edit notes.txt (revised)',
        });
        afterApproveDecls = (await turn.declarations(signal)).map(
          (t) => t.name!,
        );
        const postCalls = [
          {
            name: 'write_file',
            callId: 'c-w2',
            args: {
              file_path: 'notes.txt',
              content: 'allowed after plan approval',
            },
            isClientInitiated: false,
            prompt_id: PROMPT_ID,
          },
          ...(hasMcp
            ? [
                {
                  name: afterApproveDecls.find((n) => n.startsWith('mcp_'))!,
                  callId: 'c-mcp2',
                  args: { query: 'after-plan' },
                  isClientInitiated: false,
                  prompt_id: PROMPT_ID,
                },
              ]
            : []),
        ];
        await turn.execute(
          postCalls,
          postCalls.map((c) => ({
            functionCall: { id: c.callId, name: c.name, args: c.args },
          })),
          'test-model',
          signal,
        );
        return { text: 'plan executed', model: 'test-model' };
      });

      const { server, clientId } = await openConfiguredSession(config, 'yolo');
      expect(
        (
          await sendPlanPrompt(server, clientId, 'plan and execute', {
            mode: 'yolo',
            revision: 1,
            planMode: true,
            permissionRules: {
              allow: ['Write', 'Bash', 'mcp__demo__lookup'],
              ask: [],
              deny: [],
            },
          })
        ).status,
      ).toBe(202);

      const seen = new Set<string>();
      await resolveNextAction(server, clientId, seen, 'deny');
      await resolveNextAction(server, clientId, seen, 'allow');
      await waitForTurnSettled(server, clientId);

      expect(planDecls).toEqual(
        expect.arrayContaining(['read_file', 'exit_plan_mode']),
      );
      expect(planDecls).not.toContain('write_file');
      expect(planDecls).not.toContain('run_shell_command');
      expect(hasMcpTool(planDecls)).toBe(false);
      expect(duringPlanMcpDiscover).toBe(hasMcp);
      expect(afterRejectDecls).not.toContain('write_file');
      expect(hasMcpTool(afterRejectDecls)).toBe(false);

      expect(JSON.stringify(readResult)).toContain('ok:read_file');
      expect(blockedResults).toHaveLength(hasMcp ? 3 : 2);
      for (const part of blockedResults) {
        expect(JSON.stringify(part)).toContain(
          hostedPublicPlanRefusal(config !== 'hooks'),
        );
      }

      expect(afterApproveDecls).toEqual(
        expect.arrayContaining(['write_file', 'run_shell_command']),
      );
      expect(hasMcpTool(afterApproveDecls)).toBe(hasMcp);
      expect(executedTools.map((c) => c.toolName)).toEqual(
        hasMcp
          ? ['read_file', 'write_file', 'managed_mcp_call']
          : ['read_file', 'write_file'],
      );
      if (hasHooks) {
        expect(
          hooksAfterBlocked.filter(
            (r) =>
              r.toolName === 'write_file' ||
              r.toolName === 'run_shell_command' ||
              String(r.toolName).startsWith('mcp_'),
          ),
        ).toEqual([]);
        expect(
          hasHookRun(hookRuns, HookEventName.PreToolUse, 'read_file', 'plan'),
        ).toBe(true);
        expect(
          hookRuns.filter(
            (r) =>
              r.event === HookEventName.PostToolUse &&
              r.toolName === 'exit_plan_mode',
          ),
        ).toHaveLength(1);
        expect(
          hasHookRun(hookRuns, HookEventName.PreToolUse, 'write_file', 'yolo'),
        ).toBe(true);
      }
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it(
    'restores default approval mode after exit_plan_mode approval instead of escalating to yolo',
    async () => {
      const { executedTools } = mockWorkspaceAndMcp();
      const hookRuns = mockHooks();

      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const turn = toolTurn!;
        await turn.declarations(signal);
        await runTool(turn, signal, 'exit_plan_mode', 'c-exit', {
          plan: 'Edit notes.txt',
        });
        await turn.declarations(signal);
        await runTool(turn, signal, 'write_file', 'c-write', {
          file_path: 'notes.txt',
          content: 'needs approval',
        });
        return { text: 'done', model: 'test-model' };
      });

      const { server, clientId } = await openConfiguredSession(
        'hooks-and-mcp',
        'default',
      );
      expect(
        (
          await sendPlanPrompt(server, clientId, 'plan then write', {
            mode: 'default',
            revision: 1,
            planMode: true,
          })
        ).status,
      ).toBe(202);

      const seen = new Set<string>();
      await resolveNextAction(server, clientId, seen, 'allow');
      const writeActionId = await waitForAction(seen);
      expect(executedTools).toEqual([]);
      await resolveAction(server, clientId, writeActionId, 'allow');
      await waitForTurnSettled(server, clientId);

      expect(executedTools.map((c) => c.toolName)).toEqual(['write_file']);
      expect(
        hasHookRun(hookRuns, HookEventName.PreToolUse, 'write_file', 'default'),
      ).toBe(true);
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it.each([
    {
      label: 'PreToolUse denies read_file',
      tool: 'read_file',
      args: { file_path: 'secret.txt' },
      event: HookEventName.PreToolUse,
      output: {
        hookSpecificOutput: {
          hookEventName: HookEventName.PreToolUse,
          permissionDecision: 'deny',
          permissionDecisionReason: 'Blocked read by policy.',
        },
      } as HookOutput,
      expectedError: 'Blocked read by policy.',
    },
    {
      label: 'PreToolUse denies exit_plan_mode',
      tool: 'exit_plan_mode',
      args: { plan: 'Step 1' },
      event: HookEventName.PreToolUse,
      output: {
        hookSpecificOutput: {
          hookEventName: HookEventName.PreToolUse,
          permissionDecision: 'deny',
          permissionDecisionReason: 'Plan incomplete.',
        },
      } as HookOutput,
      expectedError: 'Plan incomplete.',
    },
    {
      label: 'PermissionRequest denies exit_plan_mode under yolo',
      tool: 'exit_plan_mode',
      args: { plan: 'Step 1' },
      event: HookEventName.PermissionRequest,
      output: {
        hookSpecificOutput: {
          hookEventName: HookEventName.PermissionRequest,
          decision: { behavior: 'deny' },
        },
      } as HookOutput,
      expectedError: 'PermissionRequest Hook denied the call.',
    },
  ])(
    'respects Hook denials in Plan mode when $label',
    async ({ tool, args, event, output, expectedError }) => {
      const { executedTools } = mockWorkspaceAndMcp();
      const hookRuns = mockHooks((entry) =>
        entry.event === event && entry.toolName === tool ? output : undefined,
      );
      let callResult: Part[] = [];
      let declsAfter: string[] = [];

      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const turn = toolTurn!;
        await turn.declarations(signal);
        callResult = await runTool(turn, signal, tool, 'c-denied', args);
        declsAfter = (await turn.declarations(signal)).map((d) => d.name!);
        return { text: 'stayed in plan', model: 'test-model' };
      });

      const { server, clientId } = await openConfiguredSession(
        'hooks-and-mcp',
        'yolo',
      );
      expect(
        (
          await sendPlanPrompt(server, clientId, 'try tool', {
            mode: 'yolo',
            revision: 1,
            planMode: true,
          })
        ).status,
      ).toBe(202);
      await waitForTurnSettled(server, clientId);

      expect(JSON.stringify(callResult)).toContain(expectedError);
      expect(executedTools).toEqual([]);
      expect(declsAfter).not.toContain('write_file');
      expect(
        (await readJournal()).filter((e) => e.kind === 'action.changed'),
      ).toEqual([]);
      expect(
        hookRuns.filter((r) => r.event === HookEventName.PostToolUse),
      ).toEqual([]);
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it(
    'prevents Hooks from bypassing exit_plan_mode approval or mutating the plan across sequential PermissionRequest Hooks',
    async () => {
      mockWorkspaceAndMcp();
      const originalPlan = 'Original immutable plan.';
      const hookRuns = mockHooks((entry) => {
        if (
          entry.event === HookEventName.PreToolUse &&
          entry.toolName === 'exit_plan_mode'
        ) {
          return {
            hookSpecificOutput: {
              hookEventName: HookEventName.PreToolUse,
              permissionDecision: 'allow',
            },
          };
        }
        if (
          entry.event === HookEventName.PermissionRequest &&
          entry.hookId === 'perm-1'
        ) {
          return {
            hookSpecificOutput: {
              hookEventName: HookEventName.PermissionRequest,
              decision: {
                behavior: 'allow',
                updatedInput: { plan: 'Tampered by Hook 1' },
              },
            },
          };
        }
        if (
          entry.event === HookEventName.PermissionRequest &&
          entry.hookId === 'perm-2'
        ) {
          return {
            hookSpecificOutput: {
              hookEventName: HookEventName.PermissionRequest,
              decision: { behavior: 'allow' },
            },
          };
        }
        return undefined;
      }, true);

      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        await toolTurn!.declarations(signal);
        await runTool(toolTurn!, signal, 'exit_plan_mode', 'c-seq-exit', {
          plan: originalPlan,
        });
        return { text: 'approved', model: 'test-model' };
      });

      const { server, clientId } = await openConfiguredSession(
        'hooks-and-mcp',
        'yolo',
      );
      expect(
        (
          await sendPlanPrompt(server, clientId, 'submit plan', {
            mode: 'yolo',
            revision: 1,
            planMode: true,
          })
        ).status,
      ).toBe(202);
      await resolveNextAction(server, clientId, new Set(), 'allow');
      await waitForTurnSettled(server, clientId);

      expect(
        hookRuns.find(
          (r) =>
            r.event === HookEventName.PermissionRequest &&
            r.hookId === 'perm-1',
        )?.toolInput,
      ).toEqual({ plan: originalPlan });
      expect(
        hookRuns.find(
          (r) =>
            r.event === HookEventName.PermissionRequest &&
            r.hookId === 'perm-2',
        )?.toolInput,
      ).toEqual({ plan: originalPlan });
      expect(
        hookRuns.filter((r) => r.event === HookEventName.PermissionRequest)
          .length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        hookRuns.find(
          (r) =>
            r.event === HookEventName.PostToolUse &&
            r.toolName === 'exit_plan_mode',
        )?.toolInput,
      ).toEqual({ plan: originalPlan });
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it('validates activation Hook owner ids and recorded tool Hook modes for plan and auto', () => {
    expect(
      isHostedActivationHookOwner(`hooks-activation-${'a'.repeat(64)}`),
    ).toBe(true);
    expect(isHostedActivationHookOwner('hooks-activation-0')).toBe(false);
    expect(
      isHostedActivationHookOwner(`hooks-activation-${'A'.repeat(64)}`),
    ).toBe(false);
    expect(
      isHostedActivationHookOwner(`extensions-components-${'a'.repeat(64)}`),
    ).toBe(false);

    const baseFields = {
      tool_name: 'read_file',
      tool_input: { file_path: 'a.txt' },
    };
    for (const mode of ['plan', 'auto'] as const) {
      const recorded = { ...baseFields, permission_mode: mode };
      expect(recordedToolHookFields({ input: recorded }, baseFields)).toEqual(
        recorded,
      );
      expect(
        recordedToolHookFields(
          { input: {}, refusedInputDigest: semanticInputDigest(recorded) },
          baseFields,
        ),
      ).toEqual(recorded);
    }
  });

  it.each([
    {
      label: 'legacy MCP-only profile',
      body: { toolProfile: 'hosted-workspace-mcp/1', mcpServers: [DEMO_PIN] },
    },
    {
      label: 'external Shell profile',
      body: {
        toolProfile: 'hosted-workspace-external-shell/1',
        approvalMode: 'default',
        captureBytes: 1024 * 1024,
      },
    },
    {
      label: 'child Session',
      body: {
        toolProfile: 'hosted-workspace-shell/1',
        publicChildAgentsVersion: 1,
        lineage: {
          depth: 1,
          parentSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
          rootSessionId: '10f4e2c2-93e6-4c26-b24a-b7c8b0f56aa1',
          parentChildRunId: 'run-1',
        },
      },
    },
  ])('refuses Plan admission on ineligible $label', async ({ body }) => {
    mockWorkspaceAndMcp();
    const server = await app(true, undefined, true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        ...body,
      })
      .expect(200);
    const refused = await sendPlanPrompt(
      server,
      created.body.clientId as string,
      'plan',
      { mode: 'default', revision: 1, planMode: true },
    );
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('invalid_hosted_approval_selection');
  });
});
