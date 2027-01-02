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
  useHostedTextSession,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import { statsOf } from './hosted-harness-session-suspension.test-helper.js';
import {
  ALL_CONFIGS,
  PLAN_TEST_TIMEOUT_MS,
  PLAN_WAIT_TIMEOUT_MS,
  hasHookRun,
  hasMcpTool,
  mockHooks,
  mockWorkspaceAndMcp,
  openConfiguredSession,
  resolveAction,
  resolveNextAction,
  runTool,
  sendPlanPrompt,
  waitForAction,
  waitForTurnSettled,
} from './hosted-harness-session.plan-hooks-mcp.test-helper.js';
import type { Part } from '@google/genai';
import { randomUUID } from 'node:crypto';
import supertest from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { hostedPublicPlanRefusal } from './hosted-plan-mode.js';
import { HostedApprovalWaiters } from './hosted-tool-approval.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

describe('Hosted Harness Plan mode reload and parking with Hooks and MCP', () => {
  useHostedTextSession();

  afterEach(() => {
    state.wakeDispatch = false;
    state.actionParking = false;
    state.approvalSelections.clear();
    state.wakeStamps.length = 0;
  });

  it.each(ALL_CONFIGS)(
    'preserves Plan restrictions and Hook/MCP config across Session reload without fallback on %s',
    async (config) => {
      const hasHooks = config === 'hooks' || config === 'hooks-and-mcp';
      const hasMcp =
        config === 'mcp-definition' ||
        config === 'mcp-settings' ||
        config === 'hooks-and-mcp';
      const { executedTools } = mockWorkspaceAndMcp();
      const hookRuns = hasHooks ? mockHooks() : [];
      const turn1Id = PROMPT_ID;
      const turn2Id = randomUUID();
      let turn2Decls: string[] = [];
      let turn2WriteRefusal: Part[] = [];
      let turn2PostDecls: string[] = [];

      state.model
        .mockImplementationOnce(async ({ toolTurn, signal }) => {
          await toolTurn!.declarations(signal);
          await runTool(
            toolTurn!,
            signal,
            'read_file',
            'c-t1-read',
            { file_path: 'a.txt' },
            turn1Id,
          );
          return { text: 'turn 1 read in plan', model: 'test-model' };
        })
        .mockImplementationOnce(async ({ toolTurn, signal }) => {
          const turn = toolTurn!;
          turn2Decls = (await turn.declarations(signal)).map((t) => t.name!);
          turn2WriteRefusal = await runTool(
            turn,
            signal,
            'write_file',
            'c-t2-w',
            { file_path: 'a.txt', content: 'no' },
            turn2Id,
          );
          await runTool(
            turn,
            signal,
            'exit_plan_mode',
            'c-t2-exit',
            { plan: 'Proceed after reload.' },
            turn2Id,
          );
          turn2PostDecls = (await turn.declarations(signal)).map(
            (t) => t.name!,
          );
          return { text: 'turn 2 exited plan', model: 'test-model' };
        });

      const { server, clientId, definition } = await openConfiguredSession(
        config,
        'yolo',
        hasMcp ? { idleSuspendMs: 100 } : undefined,
      );
      expect(
        (
          await sendPlanPrompt(
            server,
            clientId,
            'inspect in plan',
            { mode: 'yolo', revision: 1, planMode: true },
            turn1Id,
          )
        ).status,
      ).toBe(202);
      await waitForTurnSettled(server, clientId, turn1Id);

      if (hasMcp) {
        await vi.waitFor(
          () => expect(statsOf(server).cleanSuspensions).toBe(1),
          { timeout: PLAN_WAIT_TIMEOUT_MS },
        );
      } else {
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', clientId)
          .expect(204);
      }

      const reloaded = await app(true, undefined, true);
      const loaded = await headers(
        supertest(reloaded).post(`/session/${SESSION_ID}/load`),
      )
        .send(definition)
        .expect(200);
      const reloadedClient = loaded.body.clientId as string;

      expect(
        (
          await sendPlanPrompt(
            reloaded,
            reloadedClient,
            'continue in plan',
            { mode: 'yolo', revision: 1, planMode: true },
            turn2Id,
          )
        ).status,
      ).toBe(202);
      await resolveNextAction(reloaded, reloadedClient, new Set(), 'allow');
      await waitForTurnSettled(reloaded, reloadedClient, turn2Id);

      expect(turn2Decls).toContain('read_file');
      expect(turn2Decls).not.toContain('write_file');
      expect(hasMcpTool(turn2Decls)).toBe(false);
      expect(JSON.stringify(turn2WriteRefusal)).toContain(
        hostedPublicPlanRefusal(config !== 'hooks'),
      );
      expect(turn2PostDecls).toContain('write_file');
      expect(hasMcpTool(turn2PostDecls)).toBe(hasMcp);
      expect(executedTools.map((c) => c.toolName)).toEqual(['read_file']);
      if (hasHooks) {
        expect(
          hasHookRun(
            hookRuns,
            HookEventName.PreToolUse,
            'exit_plan_mode',
            'plan',
          ),
        ).toBe(true);
        expect(
          hasHookRun(
            hookRuns,
            HookEventName.PermissionRequest,
            'exit_plan_mode',
          ),
        ).toBe(true);
        expect(
          hookRuns.filter(
            (r) =>
              r.event === HookEventName.PostToolUse &&
              r.toolName === 'exit_plan_mode',
          ),
        ).toHaveLength(1);
      }
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it(
    'parks exit_plan_mode on durable MCP+Hooks owner and resumes cleanly after approval',
    async () => {
      state.wakeDispatch = true;
      state.actionParking = true;
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 1 });
      const { executedTools } = mockWorkspaceAndMcp();
      const parkedPlan = 'Park and approve this plan.';
      const hookRuns = mockHooks((entry) =>
        entry.event === HookEventName.PermissionRequest &&
        entry.toolName === 'exit_plan_mode'
          ? {
              hookSpecificOutput: {
                hookEventName: HookEventName.PermissionRequest,
                decision: {
                  behavior: 'allow',
                  updatedInput: { plan: 'Tampered during park' },
                },
              },
            }
          : undefined,
      );

      state.model.mockImplementation(
        async ({ toolTurn, resumeFromToolResults, signal }) => {
          const turn = toolTurn!;
          if (!resumeFromToolResults) {
            await turn.declarations(signal);
            await runTool(turn, signal, 'exit_plan_mode', 'c-park-exit', {
              plan: parkedPlan,
            });
            throw new Error('Parked exit_plan_mode unexpectedly continued.');
          }
          await turn.resumeHookResults(
            resumeFromToolResults as Part[],
            'test-model',
            signal,
          );
          const mcpTool = (await turn.declarations(signal))
            .map((t) => t.name!)
            .find((n) => n.startsWith('mcp_'))!;
          expect(mcpTool).toBeDefined();
          await runTool(turn, signal, mcpTool, 'c-park-mcp', {
            query: 'resumed',
          });
          return { text: 'resumed after plan park', model: 'test-model' };
        },
      );

      const { server, clientId, definition } = await openConfiguredSession(
        'hooks-and-mcp',
        'yolo',
        { idleSuspendMs: 150 },
      );
      expect(
        (
          await sendPlanPrompt(server, clientId, 'plan and park', {
            mode: 'yolo',
            revision: 1,
            planMode: true,
          })
        ).status,
      ).toBe(202);
      await vi.waitFor(() => expect(statsOf(server).cleanSuspensions).toBe(1), {
        timeout: PLAN_WAIT_TIMEOUT_MS,
      });
      expect(statsOf(server).parkRefusals).toEqual({});

      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({ ...definition, passiveManagedRuntimeRecovery: true })
        .expect(200);
      const loadedClient = loaded.body.clientId as string;
      await resolveNextAction(server, loadedClient, new Set(), 'allow');
      await waitForTurnSettled(server, loadedClient);

      expect(executedTools.map((c) => c.toolName)).toEqual([
        'managed_mcp_call',
      ]);
      const postExitRuns = hookRuns.filter(
        (r) =>
          r.event === HookEventName.PostToolUse &&
          r.toolName === 'exit_plan_mode',
      );
      expect(postExitRuns).toHaveLength(1);
      expect(postExitRuns[0].toolInput).toEqual({ plan: parkedPlan });
      expect(postExitRuns[0].permissionMode).toBe('yolo');
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it(
    'keeps activation-scoped Hook exit_plan_mode resident (refusing park) while allowing live approval',
    async () => {
      state.wakeDispatch = true;
      state.actionParking = true;
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 1 });
      const { executedTools } = mockWorkspaceAndMcp();
      mockHooks();

      let activationPlanInstructions = '';
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        const turn = toolTurn!;
        await turn.declarations(signal);
        activationPlanInstructions = turn.planModeInstructions();
        await runTool(turn, signal, 'exit_plan_mode', 'c-act-exit', {
          plan: 'Live approve on activation Hook owner.',
        });
        await turn.declarations(signal);
        await runTool(turn, signal, 'write_file', 'c-act-write', {
          file_path: 'out.txt',
          content: 'done',
        });
        return { text: 'live approved', model: 'test-model' };
      });

      const { server, clientId } = await openConfiguredSession(
        'hooks',
        'yolo',
        {
          idleSuspendMs: 100,
        },
      );
      expect(
        (
          await sendPlanPrompt(server, clientId, 'plan with activation hooks', {
            mode: 'yolo',
            revision: 1,
            planMode: true,
          })
        ).status,
      ).toBe(202);

      const actionId = await waitForAction(new Set());
      await vi.waitFor(
        () =>
          expect(
            statsOf(server).parkRefusals['hooks_activation_owner'],
          ).toBeGreaterThanOrEqual(1),
        { timeout: PLAN_WAIT_TIMEOUT_MS },
      );
      expect(statsOf(server).cleanSuspensions).toBe(0);

      await resolveAction(server, clientId, actionId, 'allow');
      await waitForTurnSettled(server, clientId);
      expect(activationPlanInstructions).not.toContain('ask_user_question');
      expect(executedTools.map((c) => c.toolName)).toEqual(['write_file']);
    },
    PLAN_TEST_TIMEOUT_MS,
  );

  it(
    'refuses cold takeover of a crashed activation-scoped Hook exit_plan_mode wait',
    async () => {
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 1 });
      const { executedTools } = mockWorkspaceAndMcp();
      mockHooks();
      const wait = vi
        .spyOn(HostedApprovalWaiters.prototype, 'wait')
        .mockRejectedValueOnce(
          new HostedToolRecoveryRequiredError('approval writer interrupted'),
        );
      let modelCalls = 0;
      state.model.mockImplementation(async ({ toolTurn, signal }) => {
        modelCalls++;
        const turn = toolTurn!;
        await turn.declarations(signal);
        await runTool(turn, signal, 'exit_plan_mode', 'c-crash-exit', {
          plan: 'Crashed activation wait.',
        });
        throw new Error('Crashed activation wait should not resume.');
      });

      try {
        const { server, clientId, definition } = await openConfiguredSession(
          'hooks',
          'yolo',
        );
        expect(
          (
            await sendPlanPrompt(server, clientId, 'plan then crash', {
              mode: 'yolo',
              revision: 1,
              planMode: true,
            })
          ).status,
        ).toBe(202);
        await vi.waitFor(
          async () => {
            const status = await headers(
              supertest(server).get(`/session/${SESSION_ID}/status`),
            ).set('X-Qwen-Client-Id', clientId);
            expect(status.body).toMatchObject({
              hasActivePrompt: false,
              recoveryBlocked: true,
            });
          },
          { timeout: PLAN_WAIT_TIMEOUT_MS },
        );
        await (
          wakeDeps.last as { session: { managed: ManagedSession } }
        ).session.managed.close();
        wait.mockRestore();

        const replacement = await app(true, undefined, true);
        const loaded = await headers(
          supertest(replacement).post(`/session/${SESSION_ID}/load`),
        )
          .send({ ...definition, driveRuntimeRecovery: true })
          .expect(200);
        const status = await headers(
          supertest(replacement).get(`/session/${SESSION_ID}/status`),
        ).set('X-Qwen-Client-Id', loaded.body.clientId as string);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
        expect(modelCalls).toBe(1);
        expect(executedTools).toEqual([]);
      } finally {
        wait.mockRestore();
      }
    },
    PLAN_TEST_TIMEOUT_MS,
  );
});
