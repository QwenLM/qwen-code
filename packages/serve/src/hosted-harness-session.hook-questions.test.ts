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
  hookPin,
  mcpApp,
  setupHostedTextSession,
  state,
  store,
  wakeDeps,
} from './hosted-harness-session.test-helper.js';
import {
  mockApprovalTurn,
  mockModelQuestion,
  questionInput,
  statsOf,
} from './hosted-harness-session-suspension.test-helper.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HookEventName,
  type HookOutput,
} from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { type ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { findHostedApprovalContinuation } from './hosted-approval-continuation.js';
import { isHostedDurableMcpOwner } from './hosted-mcp-session.js';
import {
  HostedApprovalWaiters,
  readHostedActionOptions,
} from './hosted-tool-approval.js';
import { HOSTED_QUESTION_POLICY } from './hosted-user-question.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';
import { HostedToolRecoveryRequiredError } from './hosted-workspace-tool-turn.js';

describe('questions in Sessions with Hooks or MCP', () => {
  beforeEach(setupHostedTextSession);
  afterEach(() => {
    state.wakeDispatch = false;
    state.actionParking = false;
    state.approvalSelections.clear();
  });

  const readJournal = async () =>
    (
      await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${SESSION_ID}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId: SESSION_ID,
        },
      })
    ).events;

  const definition = {
    managedSessionStore: store(),
    toolProfile: 'hosted-workspace-mcp/1',
    mcpServers: [
      { serverId: 'demo', serverRevision: 1, definitionDigest: 'a'.repeat(64) },
    ],
  };

  /** Records each Hook run, and answers the event that `output` names with it. */
  function mockHooks(output?: HookOutput) {
    const executions: Array<{ event: unknown; input: unknown; owner: string }> =
      [];
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async function (this: HostedWorkspaceBroker, operation) {
        if (operation.kind === 'hook-catalog')
          return {
            operationId: operation.operationId,
            state: 'settled',
            catalog: {
              ...operation.pin,
              hooks: [
                HookEventName.PreToolUse,
                HookEventName.PermissionRequest,
                HookEventName.PostToolUse,
                HookEventName.PostToolUseFailure,
              ].map((eventName) => ({
                hookId: eventName,
                eventName,
                sequential: false,
                async: false,
                failClosed: true,
                onceKey: null,
                config: { type: 'command' as const },
              })),
            },
          };
        const event =
          operation.kind === 'hook-execute'
            ? operation.input['hook_event_name']
            : undefined;
        if (operation.kind === 'hook-execute')
          executions.push({
            event,
            input: Reflect.get(operation.input, 'tool_input'),
            owner: this.runtimeSessionId,
          });
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: {
            success: true,
            outcome: 'success',
            duration: 0,
            ...(output && event === output.hookSpecificOutput?.['hookEventName']
              ? { output }
              : {}),
          },
        };
      },
    );
    return executions;
  }

  async function mcpQuestionApp(
    hooks: boolean,
    suspension?: Parameters<typeof app>[3],
  ) {
    const fixture = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      {
        approvalMode: 'yolo',
        approvalTimeoutMs: 60_000,
        ...(hooks ? { hookCatalog: hookPin } : {}),
      },
      suspension,
    );
    const acquire = vi.mocked(HostedWorkspaceBroker.prototype.acquire);
    const acquired = acquire.getMockImplementation()!;
    acquire.mockImplementation(async function (this: HostedWorkspaceBroker) {
      await acquired.call(this);
      this.mcpParkable = true;
      this.provisionerKind = 'local-process';
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'mcp-claim',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();
    return fixture;
  }

  async function prompt(request: supertest.Test): Promise<void> {
    const parts = [{ type: 'text', text: 'ask me' }];
    await request
      .send({
        prompt: parts,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`,
      })
      .expect(202);
  }

  it.each(
    (['MCP', 'MCP and Hooks', 'MCP and a replacing Hook'] as const).flatMap(
      (kind) =>
        (['park', 'Harness death'] as const).map(
          (interruption) => [kind, interruption] as const,
        ),
    ),
  )(
    'answers a question on a Session with %s after a %s',
    async (kind, interruption) => {
      const hooks = kind !== 'MCP';
      const replaced = kind === 'MCP and a replacing Hook';
      const asked = replaced ? 'Which region?' : 'Which target?';
      const parks = interruption === 'park';
      state.wakeDispatch = parks;
      state.actionParking = parks;
      state.wakeStamps.length = 0;
      state.approvalSelections.set(SESSION_ID, { mode: 'yolo', revision: 0 });
      // An allow must neither answer the question nor change it.
      const executions = hooks
        ? mockHooks({
            hookSpecificOutput: replaced
              ? {
                  hookEventName: HookEventName.PreToolUse,
                  updatedInput: questionInput(asked),
                }
              : {
                  hookEventName: HookEventName.PermissionRequest,
                  decision: {
                    behavior: 'allow',
                    updatedInput: questionInput('Replaced by a Hook?'),
                  },
                },
          })
        : [];
      mockApprovalTurn();
      const { declared, results } = mockModelQuestion();
      const wait = parks
        ? undefined
        : vi
            .spyOn(HostedApprovalWaiters.prototype, 'wait')
            .mockRejectedValueOnce(
              new HostedToolRecoveryRequiredError(
                'question writer interrupted',
              ),
            );
      const { server: original, authorize } = await mcpQuestionApp(
        hooks,
        parks ? { idleSuspendMs: 150 } : undefined,
      );
      await prompt(
        authorize(supertest(original).post(`/session/${SESSION_ID}/prompt`)),
      );
      let server = original;
      if (parks) {
        await vi.waitFor(
          () => expect(statsOf(original).cleanSuspensions).toBe(1),
          { timeout: 5000 },
        );
        expect(statsOf(original).parkRefusals).toEqual({});
      } else {
        await vi.waitFor(
          async () =>
            expect(
              (
                await authorize(
                  supertest(original).get(`/session/${SESSION_ID}/status`),
                )
              ).body,
            ).toMatchObject({ hasActivePrompt: false, recoveryBlocked: true }),
          { timeout: 5000 },
        );
        const { managed } = (
          wakeDeps.last as { session: { managed: ManagedSession } }
        ).session;
        const saved = await findHostedApprovalContinuation(managed, PROMPT_ID);
        // Only a question that hands the mount back pins the provider.
        expect(saved!.plan.runtime).not.toHaveProperty('provisionerKind');
        const options = await readHostedActionOptions(
          managed,
          managed.authority.action(saved!.plan.actionId!)!,
        );
        expect(options).toMatchObject({
          v: 4,
          questions: [{ prompt: asked }],
        });
        await managed.close();
        wait!.mockRestore();
        server = await app(true);
      }
      expect(declared).toEqual([expect.arrayContaining(['ask_user_question'])]);
      expect(results).toEqual([]);

      const loaded = await headers(
        supertest(server).post(`/session/${SESSION_ID}/load`),
      )
        .send({
          ...definition,
          ...(parks
            ? { passiveManagedRuntimeRecovery: true }
            : { driveRuntimeRecovery: true }),
        })
        .expect(200);
      const client = loaded.body.clientId as string;
      const requests = (await readJournal()).filter(
        (event) =>
          event.kind === 'action.changed' &&
          event.payload['state'] === 'requested',
      );
      expect(requests).toHaveLength(1);
      await headers(
        supertest(server).post(
          `/session/${SESSION_ID}/actions/${requests[0].payload['requestId']}/resolve`,
        ),
      )
        .set('X-Qwen-Client-Id', client)
        .send({
          answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
          inputRevision: 1,
          policyRevision: HOSTED_QUESTION_POLICY,
        })
        .expect(200);
      await vi.waitFor(
        async () =>
          expect(
            (await readJournal()).filter(
              (event) => event.kind === 'turn.settled',
            ),
          ).toMatchObject([{ payload: { outcome: 'completed' } }]),
        { timeout: 5000 },
      );

      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0])).toContain(asked);
      expect(JSON.stringify(results[0])).toContain('q1o2');
      expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
      const owner = executions[0]?.owner;
      if (hooks) expect(isHostedDurableMcpOwner(owner)).toBe(true);
      expect(executions).toEqual(
        hooks
          ? [
              HookEventName.PreToolUse,
              HookEventName.PermissionRequest,
              HookEventName.PostToolUse,
            ].map((event) => ({
              event,
              input: questionInput(
                event === HookEventName.PreToolUse ? undefined : asked,
              ),
              owner,
            }))
          : [],
      );
      if (parks)
        await vi.waitFor(
          () => expect(statsOf(server).cleanSuspensions).toBe(2),
          { timeout: 5000 },
        );
      else
        await headers(supertest(server).post(`/session/${SESSION_ID}/detach`))
          .set('X-Qwen-Client-Id', client)
          .expect(204);
    },
  );

  it.each([
    {
      by: 'a PreToolUse Hook denies',
      event: HookEventName.PreToolUse,
      output: {
        permissionDecision: 'deny',
        permissionDecisionReason: 'Do not ask now.',
      },
      runs: [HookEventName.PreToolUse],
      refusal: 'Do not ask now.',
    },
    {
      by: 'a PreToolUse Hook makes invalid',
      event: HookEventName.PreToolUse,
      output: { updatedInput: { questions: [] } },
      runs: [HookEventName.PreToolUse],
      refusal: 'Ask between one and four questions.',
    },
    {
      by: 'a PermissionRequest Hook denies',
      event: HookEventName.PermissionRequest,
      output: { decision: { behavior: 'deny' } },
      runs: [HookEventName.PreToolUse, HookEventName.PermissionRequest],
      refusal: 'PermissionRequest Hook denied the call.',
    },
  ])('does not ask a question that $by', async (row) => {
    const executions = mockHooks({
      hookSpecificOutput: { hookEventName: row.event, ...row.output },
    });
    mockApprovalTurn();
    const { results } = mockModelQuestion();
    const { server, authorize } = await mcpQuestionApp(true);
    await prompt(
      authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`)),
    );
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal()).some((event) => event.kind === 'turn.settled'),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(JSON.stringify(results)).toContain(row.refusal);
    expect(executions.map(({ event }) => event)).toEqual(row.runs);
    expect(
      (await readJournal()).filter((event) => event.kind === 'action.changed'),
    ).toEqual([]);
  });

  // Such a catalog's owner belongs to one activation, so nothing could resume
  // the question after that activation.
  it('does not offer questions on a Session-definition Hook catalog without MCP', async () => {
    mockHooks();
    mockApprovalTurn();
    const { declared } = mockModelQuestion();
    const server = await app(true);
    const created = await headers(supertest(server).post('/session'))
      .send({
        sessionId: SESSION_ID,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        hookCatalog: hookPin,
        approvalMode: 'yolo',
      })
      .expect(200);
    const client = created.body.clientId as string;
    await prompt(
      headers(supertest(server).post(`/session/${SESSION_ID}/prompt`)).set(
        'X-Qwen-Client-Id',
        client,
      ),
    );
    await vi.waitFor(() => expect(declared).toHaveLength(1), {
      timeout: 5000,
    });
    expect(declared[0]).toContain('read_file');
    expect(declared[0]).not.toContain('ask_user_question');
  });
});
