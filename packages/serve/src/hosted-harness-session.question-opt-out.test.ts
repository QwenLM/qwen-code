/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BOOT_ID,
  PROMPT_ID,
  SESSION_ID,
  app,
  headers,
  hookPin,
  mcpApp,
  state,
  store,
  useHostedTextSession,
} from './hosted-harness-session.test-helper.js';
import {
  mockApprovalTurn,
  questionInput,
  statsOf,
} from './hosted-harness-session-suspension.test-helper.js';
import {
  BOOT_ID_2,
  replacementApp,
  replacementHeaders,
  storeFor,
} from './hosted-harness-session-takeover.test-helper.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Part } from '@google/genai';
import supertest from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HookEventName } from '@qwen-code/qwen-code-core/hooks/types.js';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { questionWaitDefinitionAdmitted } from './hosted-question-wait.js';
import {
  HOSTED_TOOL_APPROVAL_POLICY,
  HostedApprovalWaiters,
} from './hosted-tool-approval.js';
import { HOSTED_QUESTION_POLICY } from './hosted-user-question.js';
import { HostedWorkspaceBroker } from './hosted-workspace-broker.js';

const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';

describe('per-Session ask_user_question opt-out', () => {
  useHostedTextSession();
  let waitedRequests: string[] = [];
  beforeEach(() => {
    waitedRequests = [];
    const wait = HostedApprovalWaiters.prototype.wait;
    vi.spyOn(HostedApprovalWaiters.prototype, 'wait').mockImplementation(
      function (this: HostedApprovalWaiters, requestId, ...rest) {
        waitedRequests.push(requestId);
        return wait.call(this, requestId, ...rest);
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'fileHistory').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        return {
          ownerSessionId: this.harnessSessionId,
          snapshots: [],
          files: {},
        };
      },
    );
  });
  afterEach(() => {
    state.wakeDispatch = false;
    state.actionParking = false;
    state.approvalSelections.clear();
  });

  const readJournal = async (sessionId: string) =>
    (
      await LocalJsonlManagedSessionJournalStore.read({
        transcriptPath: path.join(state.root, `${sessionId}.jsonl`),
        runtimeBaseDir: state.root,
        sessionKey: {
          tenantId: 'tenant',
          workspaceId: 'workspace',
          sessionId,
        },
      })
    ).events;

  const createSession = async (
    server: Awaited<ReturnType<typeof app>>,
    sessionId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await headers(supertest(server).post('/session'))
      .send({
        sessionId,
        sessionScope: 'thread',
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        approvalMode: 'default',
        approvalTimeoutMs: 60_000,
        ...extra,
      })
      .expect(200);
    return res.body.clientId as string;
  };

  const sendPrompt = async (
    server: Awaited<ReturnType<typeof app>>,
    sessionId: string,
    clientId: string,
    promptId: string,
    text = 'run task',
  ) => {
    const parts = [{ type: 'text', text }];
    await headers(supertest(server).post(`/session/${sessionId}/prompt`))
      .set('X-Qwen-Client-Id', clientId)
      .send({
        prompt: parts,
        promptId,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`,
      })
      .expect(202);
  };

  it('omits ask_user_question only in disabled Session A, refuses scripted calls without waiting, and preserves opt-out after idle suspension and reattach', async () => {
    mockApprovalTurn();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'mountClaim').mockReturnValue(
      'claim-1',
    );
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'releaseMount',
    ).mockResolvedValue();

    const promptToSession = new Map<string, string>();
    const trackPrompt = async (
      server: Awaited<ReturnType<typeof app>>,
      sessionId: string,
      clientId: string,
      promptId: string,
      text: string,
    ) => {
      promptToSession.set(promptId, sessionId);
      await sendPrompt(server, sessionId, clientId, promptId, text);
    };
    const declaredBySession = new Map<string, string[][]>();
    const resultsBySession = new Map<string, Part[][]>();
    state.model.mockImplementation(
      async ({ promptId, toolTurn, resumeFromToolResults, signal }) => {
        const pid = promptId!;
        const sid = promptToSession.get(pid)!;
        let parts = resumeFromToolResults as Part[] | undefined;
        if (!parts) {
          const names = (await toolTurn!.declarations(signal)).map(
            (tool) => tool.name!,
          );
          const list = declaredBySession.get(sid) ?? [];
          list.push(names);
          declaredBySession.set(sid, list);
          // Scripted model attempts a valid ask_user_question in BOTH A and B,
          // even though A omitted the tool from declarations.
          const call = {
            name: 'ask_user_question',
            callId: `q-${pid}`,
            args: questionInput('Which date range?'),
            isClientInitiated: false,
            prompt_id: pid,
          };
          parts = await toolTurn!.execute(
            [call],
            [
              {
                functionCall: {
                  id: call.callId,
                  name: call.name,
                  args: call.args,
                },
              },
            ],
            'test-model',
            signal,
          );
        }
        const results = resultsBySession.get(sid) ?? [];
        results.push(parts);
        resultsBySession.set(sid, results);
        return { text: `done:${sid}`, model: 'test-model' };
      },
    );

    const server = await app(true, undefined, undefined, {
      idleSuspendMs: 300,
    });
    const clientA = await createSession(server, SESSION_A, {
      askUserQuestionEnabled: false,
    });

    // First Turn in A: omitted from declarations, refused cleanly without Action.
    const promptA1 = randomUUID();
    await trackPrompt(
      server,
      SESSION_A,
      clientA,
      promptA1,
      'unattended report',
    );
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_A)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptA1 &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(declaredBySession.get(SESSION_A)?.[0]).not.toContain(
      'ask_user_question',
    );
    expect(declaredBySession.get(SESSION_A)?.[0]).toContain('read_file');
    const refusalA1 = JSON.stringify(resultsBySession.get(SESSION_A)?.[0]);
    expect(refusalA1).toContain('ask_user_question is disabled');
    expect(refusalA1).not.toContain('User provided the following answers');
    expect(
      (await readJournal(SESSION_A)).filter(
        (event) => event.kind === 'action.changed',
      ),
    ).toEqual([]);

    // First Turn in B (same Workspace): advertises ask_user_question and runs normal Q&A flow.
    const clientB = await createSession(server, SESSION_B);
    const promptB1 = randomUUID();
    await trackPrompt(server, SESSION_B, clientB, promptB1, 'interactive');
    let questionActionId = '';
    await vi.waitFor(
      () => {
        expect(waitedRequests).toHaveLength(1);
        questionActionId = waitedRequests[0];
      },
      { timeout: 5000 },
    );
    expect(declaredBySession.get(SESSION_B)?.[0]).toContain(
      'ask_user_question',
    );
    await headers(
      supertest(server).post(
        `/session/${SESSION_B}/actions/${questionActionId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientB)
      .send({
        answers: [{ questionId: 'q1', optionIds: ['q1o1'] }],
        inputRevision: 1,
        policyRevision: HOSTED_QUESTION_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_B)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptB1 &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(JSON.stringify(resultsBySession.get(SESSION_B)?.[0])).toContain(
      'q1o1',
    );

    // Wait for both A and B to idle-suspend.
    await vi.waitFor(
      () => expect(statsOf(server).cleanSuspensions).toBeGreaterThanOrEqual(2),
      { timeout: 5000 },
    );

    // Conflicting load flag on cold reattach must be rejected fail-closed.
    const conflictA = await headers(
      supertest(server).post(`/session/${SESSION_A}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        askUserQuestionEnabled: true,
      })
      .expect(409);
    expect(conflictA.body.code).toBe('hosted_tool_profile_conflict');

    // Reattach A (even omitting askUserQuestionEnabled in /load) restores opt-out from definition.
    const reloadedA = await headers(
      supertest(server).post(`/session/${SESSION_A}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    const reloadedClientA = reloadedA.body.clientId as string;

    // Resident conflict check on already-attached A also refuses true.
    await headers(supertest(server).post(`/session/${SESSION_A}/load`))
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        askUserQuestionEnabled: true,
      })
      .expect(409);

    // Turn 2 in A after idle suspension & reattach: still omitted and refused.
    const promptA2 = randomUUID();
    await trackPrompt(server, SESSION_A, reloadedClientA, promptA2, 'turn 2');
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_A)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptA2 &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(declaredBySession.get(SESSION_A)?.[1]).not.toContain(
      'ask_user_question',
    );
    expect(JSON.stringify(resultsBySession.get(SESSION_A)?.[1])).toContain(
      'ask_user_question is disabled',
    );
    expect(
      (await readJournal(SESSION_A)).filter(
        (event) => event.kind === 'action.changed',
      ),
    ).toEqual([]);

    // Mirror conflict check: enabled Session B (omitted flag) refuses cold load with false.
    const conflictBCold = await headers(
      supertest(server).post(`/session/${SESSION_B}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        askUserQuestionEnabled: false,
      })
      .expect(409);
    expect(conflictBCold.body.code).toBe('hosted_tool_profile_conflict');

    // Reattach B after idle suspension: still advertises and runs ask_user_question.
    const reloadedB = await headers(
      supertest(server).post(`/session/${SESSION_B}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
      })
      .expect(200);
    const reloadedClientB = reloadedB.body.clientId as string;

    // Resident conflict check on already-attached enabled Session B also refuses false.
    const conflictBResident = await headers(
      supertest(server).post(`/session/${SESSION_B}/load`),
    )
      .send({
        managedSessionStore: store(),
        toolProfile: 'hosted-workspace-files/1',
        askUserQuestionEnabled: false,
      })
      .expect(409);
    expect(conflictBResident.body.code).toBe('hosted_tool_profile_conflict');
    const promptB2 = randomUUID();
    await trackPrompt(server, SESSION_B, reloadedClientB, promptB2, 'turn 2');
    let questionActionId2 = '';
    await vi.waitFor(
      () => {
        expect(waitedRequests).toHaveLength(2);
        questionActionId2 = waitedRequests[1];
      },
      { timeout: 5000 },
    );
    expect(declaredBySession.get(SESSION_B)?.[1]).toContain(
      'ask_user_question',
    );
    await headers(
      supertest(server).post(
        `/session/${SESSION_B}/actions/${questionActionId2}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', reloadedClientB)
      .send({
        answers: [{ questionId: 'q1', optionIds: ['q1o2'] }],
        inputRevision: 1,
        policyRevision: HOSTED_QUESTION_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_B)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptB2 &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
  });

  it('retains write approvals and exit_plan_mode consent when ask_user_question is disabled, and cannot enable questions on ineligible profiles', async () => {
    mockApprovalTurn();
    const server = await app(true);

    // 1. write_file still requests approval in default mode when questions are disabled.
    const clientA = await createSession(server, SESSION_A, {
      askUserQuestionEnabled: false,
    });
    const promptApprove = randomUUID();
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const names = (await toolTurn!.declarations(signal)).map((t) => t.name);
      expect(names).not.toContain('ask_user_question');
      expect(names).toContain('write_file');
      const call = {
        name: 'write_file',
        callId: 'write-1',
        args: { file_path: 'report.md', content: 'ok' },
        isClientInitiated: false,
        prompt_id: promptApprove,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      return { text: 'wrote', model: 'test-model' };
    });
    await sendPrompt(server, SESSION_A, clientA, promptApprove, 'write file');
    let writeActionId = '';
    await vi.waitFor(
      () => {
        expect(waitedRequests).toHaveLength(1);
        writeActionId = waitedRequests[0];
      },
      { timeout: 5000 },
    );
    await headers(
      supertest(server).post(
        `/session/${SESSION_A}/actions/${writeActionId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientA)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_A)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptApprove &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );

    // 2. Plan mode: exit_plan_mode still requires user consent, while
    //    planModeInstructions omits ask_user_question.
    const planSession = randomUUID();
    const clientPlan = await createSession(server, planSession, {
      askUserQuestionEnabled: false,
    });
    const promptPlan = randomUUID();
    const planParts = [{ type: 'text', text: 'make a plan' }];
    let observedPlanPrompt = '';
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      const names = (await toolTurn!.declarations(signal)).map((t) => t.name);
      expect(names).toContain('exit_plan_mode');
      expect(names).not.toContain('ask_user_question');
      observedPlanPrompt = toolTurn!.planModeInstructions();
      const call = {
        name: 'exit_plan_mode',
        callId: 'plan-exit-1',
        args: { plan: '# Plan\n1. Run report.' },
        isClientInitiated: false,
        prompt_id: promptPlan,
      };
      await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      return { text: 'planned', model: 'test-model' };
    });
    await headers(supertest(server).post(`/session/${planSession}/prompt`))
      .set('X-Qwen-Client-Id', clientPlan)
      .send({
        prompt: planParts,
        promptId: promptPlan,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(planParts)).digest('hex')}`,
        approvalSelection: { mode: 'default', revision: 1, planMode: true },
      })
      .expect(202);
    let planActionId = '';
    await vi.waitFor(
      () => {
        expect(waitedRequests).toHaveLength(2);
        planActionId = waitedRequests[1];
      },
      { timeout: 5000 },
    );
    expect(observedPlanPrompt).toContain('exit_plan_mode');
    expect(observedPlanPrompt).not.toContain('ask_user_question');
    await headers(
      supertest(server).post(
        `/session/${planSession}/actions/${planActionId}/resolve`,
      ),
    )
      .set('X-Qwen-Client-Id', clientPlan)
      .send({
        optionId: 'allow',
        inputRevision: 1,
        policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
      })
      .expect(200);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(planSession)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === promptPlan &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );

    // 3. Passing askUserQuestionEnabled: true cannot enable questions on an
    //    ineligible profile (foregroundOnly or Hook catalog without MCP).
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockResolvedValue({
      operationId: 'hook-cat',
      state: 'settled',
      catalog: {
        ...hookPin,
        hooks: [
          {
            hookId: HookEventName.PreToolUse,
            eventName: HookEventName.PreToolUse,
            sequential: false,
            async: false,
            failClosed: true,
            onceKey: null,
            config: { type: 'command' as const },
          },
        ],
      },
    });
    for (const ineligible of [
      { foregroundOnly: true, askUserQuestionEnabled: true },
      { hookCatalog: hookPin, askUserQuestionEnabled: true },
    ]) {
      const sid = randomUUID();
      const cid = await createSession(server, sid, ineligible);
      const declared: string[][] = [];
      state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
        declared.push(
          (await toolTurn!.declarations(signal)).map((tool) => tool.name!),
        );
        return { text: 'ok', model: 'test-model' };
      });
      const pid = randomUUID();
      await sendPrompt(server, sid, cid, pid, 'check ineligible');
      await vi.waitFor(
        async () =>
          expect(
            (await readJournal(sid)).some(
              (event) =>
                event.kind === 'turn.settled' &&
                event.payload['turnId'] === pid &&
                event.payload['outcome'] === 'completed',
            ),
          ).toBe(true),
        { timeout: 5000 },
      );
      expect(declared).toHaveLength(1);
      expect(declared[0]).toContain('read_file');
      expect(declared[0]).not.toContain('ask_user_question');
    }

    // 4. Invalid non-boolean askUserQuestionEnabled is rejected with 400.
    const invalid = await headers(supertest(server).post('/session'))
      .send({
        sessionId: randomUUID(),
        sessionScope: 'thread',
        managedSessionStore: { ...store(), writerId: BOOT_ID },
        toolProfile: 'hosted-workspace-files/1',
        approvalMode: 'default',
        askUserQuestionEnabled: 'false',
      })
      .expect(400);
    expect(invalid.body.code).toBe('invalid_hosted_ask_user_question_enabled');

    // 5. Question wait definition eligibility also refuses disabled definitions.
    expect(
      questionWaitDefinitionAdmitted({
        toolProfile: 'hosted-workspace-files/1',
      }),
    ).toBe(true);
    expect(
      questionWaitDefinitionAdmitted({
        toolProfile: 'hosted-workspace-files/1',
        askUserQuestionEnabled: false,
      }),
    ).toBe(false);
  });

  it('refuses scripted ask_user_question on a disabled MCP + Hooks Session without running Hooks or creating an Action', async () => {
    const hookExecutions: unknown[] = [];
    vi.spyOn(
      HostedWorkspaceBroker.prototype,
      'authorizeLifecycle',
    ).mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'hookControl').mockImplementation(
      async (operation) => {
        if (operation.kind === 'hook-catalog') {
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
        }
        hookExecutions.push(operation);
        return {
          operationId: operation.operationId,
          state: 'settled',
          result: { success: true, outcome: 'success', duration: 0 },
        };
      },
    );
    mockApprovalTurn();
    const declared: string[][] = [];
    const results: Part[][] = [];
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      declared.push(
        (await toolTurn!.declarations(signal)).map((tool) => tool.name!),
      );
      const call = {
        name: 'ask_user_question',
        callId: 'disabled-hook-q',
        args: questionInput('Should hooks run?'),
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      const parts = await toolTurn!.execute(
        [call],
        [
          {
            functionCall: {
              id: call.callId,
              name: call.name,
              args: call.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      results.push(parts);
      return { text: 'done', model: 'test-model' };
    });

    const { server, authorize } = await mcpApp(
      false,
      ['demo'],
      'hosted-workspace-mcp/1',
      {
        approvalMode: 'yolo',
        approvalTimeoutMs: 60_000,
        hookCatalog: hookPin,
        askUserQuestionEnabled: false,
      },
    );
    const parts = [{ type: 'text', text: 'run with hooks' }];
    await authorize(supertest(server).post(`/session/${SESSION_ID}/prompt`))
      .send({
        prompt: parts,
        promptId: PROMPT_ID,
        payloadDigest: `sha256:${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`,
      })
      .expect(202);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_ID)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );

    expect(declared[0]).not.toContain('ask_user_question');
    expect(JSON.stringify(results[0])).toContain(
      'ask_user_question is disabled',
    );
    expect(hookExecutions).toEqual([]);
    expect(HostedWorkspaceBroker.prototype.execute).not.toHaveBeenCalled();
    expect(
      (await readJournal(SESSION_ID)).filter(
        (event) => event.kind === 'action.changed',
      ),
    ).toEqual([]);
  });

  it('preserves ask_user_question opt-out across a runtime takeover (/managed-runtime/continue)', async () => {
    mockApprovalTurn();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockImplementation((_id, _payload, signal) =>
        signal?.aborted
          ? Promise.reject(new Error('aborted'))
          : new Promise((_, reject) =>
              signal?.addEventListener(
                'abort',
                () => reject(new Error('aborted')),
                { once: true },
              ),
            ),
      );
    const server = await app(true);
    const clientId = await createSession(server, SESSION_ID, {
      approvalMode: 'yolo',
      askUserQuestionEnabled: false,
    });
    const writeCall = {
      name: 'write_file',
      callId: 'takeover-write-1',
      args: { file_path: 'report.md', content: 'draft' },
      isClientInitiated: false,
      prompt_id: PROMPT_ID,
    };
    state.model.mockImplementationOnce(
      async ({ toolTurn, signal }) =>
        toolTurn!.execute(
          [writeCall],
          [
            {
              functionCall: {
                id: writeCall.callId,
                name: writeCall.name,
                args: writeCall.args,
              },
            },
          ],
          'test-model',
          signal,
        ) as never,
    );
    await sendPrompt(server, SESSION_ID, clientId, PROMPT_ID, 'write report');
    await vi.waitFor(() => expect(execute).toHaveBeenCalled(), {
      timeout: 5000,
    });
    await headers(supertest(server).post(`/session/${SESSION_ID}/cancel`))
      .set('X-Qwen-Client-Id', clientId)
      .expect(204);
    await vi.waitFor(
      async () => {
        const status = await headers(
          supertest(server).get(`/session/${SESSION_ID}/status`),
        )
          .set('X-Qwen-Client-Id', clientId)
          .expect(200);
        expect(status.body).toMatchObject({
          hasActivePrompt: false,
          recoveryBlocked: true,
        });
      },
      { timeout: 5000 },
    );
    await headers(supertest(server).delete(`/session/${SESSION_ID}`)).expect(
      204,
    );

    execute.mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'written' }],
    });
    const replacement = await replacementApp();
    const loaded = await replacementHeaders(
      supertest(replacement).post(`/session/${SESSION_ID}/load`),
    )
      .send({
        managedSessionStore: storeFor(BOOT_ID_2),
        toolProfile: 'hosted-workspace-files/1',
        driveRuntimeRecovery: true,
      })
      .expect(200);
    const recoveryMeta = loaded.body._meta?.[
      'qwen.daemon.managedRuntimeRecovery'
    ] as { checkpointId: string; activationId: string };
    expect(recoveryMeta?.checkpointId).toBeDefined();
    expect(recoveryMeta?.activationId).toBeDefined();

    let takeoverDeclared: string[] = [];
    let takeoverRefusal: Part[] = [];
    state.model.mockImplementationOnce(async ({ toolTurn, signal }) => {
      takeoverDeclared = (await toolTurn!.declarations(signal)).map(
        (tool) => tool.name!,
      );
      const qCall = {
        name: 'ask_user_question',
        callId: 'takeover-q-1',
        args: questionInput('Ask after takeover?'),
        isClientInitiated: false,
        prompt_id: PROMPT_ID,
      };
      takeoverRefusal = await toolTurn!.execute(
        [qCall],
        [
          {
            functionCall: {
              id: qCall.callId,
              name: qCall.name,
              args: qCall.args,
            },
          },
        ],
        'test-model',
        signal,
      );
      return { text: 'continued', model: 'test-model' };
    });

    await replacementHeaders(
      supertest(replacement).post(
        `/session/${SESSION_ID}/managed-runtime/continue`,
      ),
    )
      .set('X-Qwen-Client-Id', loaded.body.clientId as string)
      .send({
        promptId: PROMPT_ID,
        checkpointId: recoveryMeta.checkpointId,
        activationId: recoveryMeta.activationId,
      })
      .expect(200);
    await vi.waitFor(
      async () =>
        expect(
          (await readJournal(SESSION_ID)).some(
            (event) =>
              event.kind === 'turn.settled' &&
              event.payload['turnId'] === PROMPT_ID &&
              event.payload['outcome'] === 'completed',
          ),
        ).toBe(true),
      { timeout: 5000 },
    );
    expect(takeoverDeclared).toContain('read_file');
    expect(takeoverDeclared).not.toContain('ask_user_question');
    expect(JSON.stringify(takeoverRefusal)).toContain(
      'ask_user_question is disabled',
    );
    expect(
      (await readJournal(SESSION_ID)).filter(
        (event) => event.kind === 'action.changed',
      ),
    ).toEqual([]);
  });
});
