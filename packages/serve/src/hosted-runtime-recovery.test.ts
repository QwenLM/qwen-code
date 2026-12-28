/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import { LocalManagedSessionAuthority } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-authority.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import {
  stopParkedRuntimeExecutions,
  settleParkedTurnCancelled,
  answerCommittedTurnCalls,
  answerResumedTurnCalls,
  recoverHostedRuntimeTurn,
  HostedRecoveryQuiescingError,
  RecoveryDeclined,
  settleInterruptedTurnRuntime,
  type HostedRecoveryTurn,
  type HostedRuntimeRecoveryOutcome,
} from './hosted-runtime-recovery.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HostedTeamSession } from './hosted-team-session.js';
import {
  commitHostedFileHistory,
  readHostedFileHistory,
} from './hosted-file-history.js';
import { HARNESS_MODEL_START_PHASES } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  HostedWorkspaceBroker,
  HostedWorkspaceBrokerExecutionUnresolved,
  HostedWorkspaceBrokerRejection,
  type HostedBrokerExecutionState,
} from './hosted-workspace-broker.js';
import { hostedRuntimeSessionId } from './hosted-workspace-tool-turn.js';
import { hostedPromptKey } from './hosted-member-chain.js';
import { sessionCommandId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-command-operations.js';
import { HOSTED_TOOL_APPROVAL_POLICY } from './hosted-tool-approval.js';
import { HTTP_MANAGED_SESSION_STORE_CONTRACT } from '@qwen-code/qwen-code-core/managed-runtime/http-managed-session-store.js';
import {
  RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
  WORKSPACE_CAPABILITY_DIGEST,
} from './managed-workspace-activation.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
const EXECUTION_ID = 'exec-1';
const DIGEST = 'a'.repeat(64);

function mustRecover(
  outcome: HostedRuntimeRecoveryOutcome,
): HostedRecoveryTurn {
  if (outcome.kind !== 'recovered')
    throw new Error(
      `expected a recovery, got ${outcome.kind} (${outcome.kind === 'declined' ? outcome.reason : ''})`,
    );
  return outcome.turn;
}

describe('recoverHostedRuntimeTurn', () => {
  let root: string;

  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    root = await mkdtemp(path.join(tmpdir(), 'hosted-recovery-test-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  async function open(
    workerId: string,
    create: boolean,
    toolProfile = 'hosted-workspace-files/1',
  ) {
    const sessionKey = {
      tenantId: 'tenant',
      workspaceId: 'workspace',
      sessionId: SESSION_ID,
    };
    const resourceStore = LocalManagedSessionResourceStore.create({
      runtimeBaseDir: root,
      sessionKey,
    });
    const refs = create
      ? {
          definitionRef: await resourceStore.publish(
            'managed-definition',
            Buffer.from(
              JSON.stringify({
                engine: 'managed',
                sessionId: SESSION_ID,
                toolProfile,
              }),
            ),
          ),
          rootSnapshotRef: await resourceStore.publish(
            'managed-root',
            Buffer.from(JSON.stringify({ cwd: root })),
          ),
          createdBy: 'hosted-harness',
        }
      : undefined;
    return openManagedSession({
      runtimeBaseDir: root,
      transcriptPath: '',
      sessionId: SESSION_ID,
      sessionKey,
      cwd: root,
      version: 'hosted-harness/1',
      workerId,
      activationLeaseDurationMs: 60_000,
      journalStore: new LocalJsonlManagedSessionJournalStore({
        runtimeBaseDir: root,
        sessionId: SESSION_ID,
        transcriptPath: path.join(root, `${SESSION_ID}.jsonl`),
      }),
      resourceStore,
      ...(refs ? { create: refs, requireNew: true } : {}),
    });
  }

  it.each([
    'context_remember',
    'context_forget',
    'context_get',
    'context_search',
  ])(
    'preserves an unconfirmed personal memory outcome during generic recovery: %s',
    async (name) => {
      const session = await open('boot-1', true);
      try {
        await createManagedHarnessHandle(session).ensureRunnable();
        await session.sink.write({
          uuid: 'memory-batch',
          parentUuid: null,
          sessionId: SESSION_ID,
          timestamp: new Date().toISOString(),
          type: 'assistant',
          cwd: root,
          version: 'hosted-harness/1',
          daemonPromptId: PROMPT_ID,
          message: {
            role: 'model',
            parts: [{ functionCall: { id: 'memory-call', name, args: {} } }],
          },
        });
        const input = {
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
        };
        expect(await answerResumedTurnCalls(input)).toBe(1);
        expect(await answerResumedTurnCalls(input)).toBe(0);
        const results = (await session.sink.project()).filter(
          (entry) => entry.type === 'tool_result',
        );
        expect(results).toHaveLength(1);
        const response =
          results[0].message?.parts?.[0].functionResponse?.response;
        expect(response?.['executionStatus']).toBe('unknown');
        expect(response?.['status']).toBe(
          ['context_remember', 'context_forget'].includes(name)
            ? 'unknown'
            : 'unavailable',
        );
        expect(String(response?.['error'])).toContain(
          'do not automatically retry',
        );
        expect(String(response?.['error'])).not.toContain('never ran');
      } finally {
        await session.close();
      }
    },
  );

  /** Drives a fresh session to a parked await_runtime checkpoint. */
  async function parkAtAwaitRuntime(
    toolName = 'write_file',
    preJournalResult = false,
    settleBeforeClose = false,
    withIntent = true,
    extraExecutionId?: string,
    runtimeSessionId = PROMPT_ID,
    readFileInput?: { file_path: string; pages?: string },
  ): Promise<ManagedSession> {
    const session = await open(
      'boot-1',
      true,
      toolName === 'glob'
        ? 'hosted-workspace-files/2'
        : 'hosted-workspace-files/1',
    );
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write a file' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify({ name: toolName })),
    );
    const activation = session.activation;
    const executionIds = [
      EXECUTION_ID,
      ...(extraExecutionId ? [extraExecutionId] : []),
    ];
    const intentRefs = new Map();
    for (const [ordinal, executionId] of executionIds.entries()) {
      const input = Buffer.from(
        JSON.stringify({
          harnessSessionId: SESSION_ID,
          runtimeSessionId,
          payloadJson: JSON.stringify({
            toolName,
            input:
              toolName === 'glob'
                ? { pattern: '**/*.ts' }
                : toolName === 'read_file'
                  ? (readFileInput ?? {
                      file_path: `${ordinal}.pdf`,
                      pages: '1-3',
                    })
                  : { file_path: `${ordinal}.txt`, content: 'x' },
          }),
        }),
      );
      const route = await session.resources.publish(
        'managed-tool-input',
        input,
      );
      intentRefs.set(executionId, route);
      if (withIntent)
        await authority.appendExecutionEvent(
          {
            operation: 'toolIntent',
            commandId: `tool-intent:${executionId}`,
            sessionKey: authority.sessionHeader.sessionKey,
            contentDigest: route.digest,
          },
          (sequence) => ({
            v: 1,
            sequence,
            eventId: `tool-intent:${executionId}`,
            sessionKey: authority.sessionHeader.sessionKey,
            kind: 'tool.intent',
            occurredAt: Date.now(),
            subject: {
              type: 'activation',
              scopeId: activation.activationId,
              ...activation,
            },
            payload: {
              executionCallId: executionId,
              batchId: 'batch-1',
              ordinal,
              toolDefinitionRef: definitionRef,
              argsRef: route,
              outcomeSource: 'runtime',
            },
          }),
          { class: 'harness', activation },
        );
    }
    await harness.commitAwaitRuntimeBatch(
      executionIds.map((executionId, ordinal) => ({
        functionCallId: ordinal === 0 ? 'call-1' : `call-${ordinal + 1}`,
        toolName,
        executionCallId: executionId,
        invocationBindingId: executionId,
        capabilityVersion: 'workspace-capability/1',
        policyVersion: 'preapproved-workspace-tools/1',
        mediaVersion: null,
        modelMessageId: 'message-1',
        partIndex: ordinal,
        ordinal,
        inputDigest: DIGEST,
        progressCursor: null,
        attemptId: 'attempt-1',
        routeRef: intentRefs.get(executionId),
      })),
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
    );
    if (preJournalResult) {
      await session.sink.write({
        uuid: 'result-1',
        parentUuid: 'message-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: toolName,
                response: { executionStatus: 'success' },
              },
            },
          ],
        },
      });
    }
    if (settleBeforeClose) {
      // The parked turn's executions all settled before the owner died.
      const outcomeRef = await session.resources.publish(
        'managed-tool-outcome',
        Buffer.from(
          JSON.stringify({
            executionCallId: EXECUTION_ID,
            functionResponse: {
              id: 'call-1',
              name: toolName,
              response: { executionStatus: 'success' },
            },
          }),
        ),
      );
      await harness.resolveAwaitRuntime(EXECUTION_ID, outcomeRef);
    }
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  /** Drives a fresh session to a parked await_agent checkpoint (#13708). */
  async function parkAtAwaitAgent(consume = false): Promise<ManagedSession> {
    const session = await open('boot-1', true, 'hosted-workspace-files/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'review the diff' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const children = new HostedChildAgentSession(
      { authority, resources: session.resources },
      authority.sessionHeader.sessionKey,
    );
    const launched = await children.admit({
      childRunId: 'prompt:call-1',
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion: 'tool',
      description: 'audit the diff',
      prompt: 'review the change',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-files/1',
        definitionRevision: 1,
        definitionDigest: authority.sessionHeader.definitionRef.digest,
      },
      workspaceMode: 'shared',
      workingDirectory: '.',
      executionCallId: 'prompt:call-1',
    });
    await harness.commitAwaitAgent(
      [
        {
          childRunId: 'prompt:call-1',
          functionCallId: 'call-1',
          toolName: 'agent',
          modelMessageId: 'message-1',
          consumed: false,
        },
      ],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      { attemptId: 'message-1', routeRef: launched.inputRef },
    );
    if (consume) await harness.resolveAwaitAgent('prompt:call-1');
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  const brokerOptions = { baseUrl: 'http://127.0.0.1:1', token: 'test' };

  it('classifies the parked agent wait without folding or acquiring', async () => {
    const parked = await parkAtAwaitAgent();
    const replacement = await open('boot-2', false);
    try {
      const before = replacement.authority.committedSequence;
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      // Classification only: the fold belongs to the continue route's
      // resume arm, so the wait sees no new commit here.
      expect(replacement.authority.committedSequence).toBe(before);
      expect(turn.acquiredRuntime).toBe(false);
      // Every run reads known and the fold always belongs to the
      // continue/cancel route, so the coordinator can drive the report.
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_agent',
        checkpointId: parked.authority.latestCheckpoint?.checkpointId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'agent',
            executionCallId: 'prompt:call-1',
            outcome: 'known',
            status: { state: 'executing' },
          },
        ],
      });
      // The wire field is required on every entry; this phase has no
      // Runtime session to name, so the hosted runtime-session identity
      // of the parked Turn rides it (R1-32).
      expect(turn.report.executions[0]?.runtimeSessionId).toBe(
        hostedRuntimeSessionId(PROMPT_ID),
      );
    } finally {
      await replacement.close();
    }
  });

  it('reports the fully-consumed agent wait as settled, never model_start', async () => {
    await parkAtAwaitAgent(true);
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_agent',
        executions: [
          {
            executionCallId: 'prompt:call-1',
            outcome: 'known',
            status: { state: 'settled' },
          },
        ],
      });
    } finally {
      await replacement.close();
    }
  });

  it('classifies the agent wait identically on a passive load', async () => {
    await parkAtAwaitAgent();
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(turn.acquiredRuntime).toBe(false);
      expect(turn.report.phase).toBe('await_agent');
      expect(turn.drivable).toBe(true);
      expect(turn.report.executions[0]).toMatchObject({
        outcome: 'known',
        status: { state: 'executing' },
      });
      expect(turn.report.executions[0]?.runtimeSessionId).toBe(
        hostedRuntimeSessionId(PROMPT_ID),
      );
    } finally {
      await replacement.close();
    }
  });

  /**
   * Drives a fresh session to a parked await_command checkpoint (H4e-b3):
   * a member's board call parked mid-wait when its owner died.
   */
  async function parkAtAwaitCommand(): Promise<ManagedSession> {
    const session = await open('boot-1', true, 'hosted-workspace-files/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write the board' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const argsRef = await session.resources.publish(
      'managed-command-args',
      Buffer.from('{}', 'utf8'),
    );
    await harness.commitAwaitCommand(
      [
        {
          commandId: sessionCommandId({
            senderSessionId: SESSION_ID,
            promptKey: hostedPromptKey(PROMPT_ID),
            callId: 'call-1',
          }),
          functionCallId: 'call-1',
          toolName: 'task_create',
          modelMessageId: 'message-1',
          folded: false,
        },
      ],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      {
        holdsWorkspaceMount: false,
        attempt: { attemptId: 'message-1', routeRef: argsRef },
      },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  it('classifies the parked command wait as drivable, like the agent wait', async () => {
    const parked = await parkAtAwaitCommand();
    const replacement = await open('boot-2', false);
    try {
      const turn = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(turn.acquiredRuntime).toBe(false);
      // Every run reads known by construction and the fold belongs to the
      // continue/cancel route's resume arm, exactly like the agent wait.
      expect(turn.drivable).toBe(true);
      expect(turn.report).toMatchObject({
        phase: 'await_command',
        checkpointId: parked.authority.latestCheckpoint?.checkpointId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'task_create',
            outcome: 'known',
            status: { state: 'executing' },
          },
        ],
      });
    } finally {
      await replacement.close();
    }
  });
  /**
   * Drives a fresh session to a parked await_action checkpoint: the model
   * answered with call-1, the approval is requested, and the owner died
   * asking. The durable Action decides through endAction below.
   */
  const ACTION_ID = '77777777-7777-4777-8777-777777777777';

  it('recovers a plan decision from call-keyed evidence even with the plan gate off', async () => {
    const session = await open('plan-recovery', true);
    try {
      await session.sink.write({
        uuid: 'plan-assistant',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'decide',
                name: 'team_plan_approval',
                args: {},
              },
            },
          ],
        },
      });
      const teams = new HostedTeamSession(
        { authority: session.authority, resources: session.resources },
        session.authority.sessionHeader.sessionKey,
      );
      const evidence = vi
        .spyOn(teams, 'planDecisionEvidence')
        .mockResolvedValue(
          'Decision committed; continuation not delivered. Request cmd_plan.',
        );
      const generic = vi.spyOn(teams, 'committedBy');
      await answerCommittedTurnCalls({
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        teams,
      });
      expect(evidence).toHaveBeenCalledTimes(1);
      expect(evidence.mock.calls[0]?.[0]).toContain('decide');
      expect(generic).not.toHaveBeenCalled();
      expect(JSON.stringify(await session.sink.project())).toContain(
        'continuation not delivered',
      );
    } finally {
      await session.close();
    }
  });

  async function parkAtAwaitAction(
    expiresAt = Date.now() + 3_600_000,
  ): Promise<ManagedSession> {
    const session = await open('boot-1', true);
    const harness = createManagedHarnessHandle(session);
    await harness.ensureRunnable();
    await session.sink.write({
      uuid: 'assistant-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'assistant',
      cwd: root,
      version: 'hosted-harness/1',
      daemonPromptId: PROMPT_ID,
      message: {
        role: 'assistant',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'write_file',
              args: { file_path: '0.txt', content: 'x' },
            },
          },
        ],
      },
    });
    await harness.commitDurableWait(
      {
        requestId: ACTION_ID,
        kind: 'permission',
        source: 'tool_call',
        optionsRef: await session.resources.publish(
          'managed-action-options',
          Buffer.from(
            JSON.stringify({
              v: 3,
              requestId: ACTION_ID,
              turnId: PROMPT_ID,
              functionCallId: 'call-1',
              toolName: 'write_file',
              policyRevision: HOSTED_TOOL_APPROVAL_POLICY,
              inputRevision: 1,
              createdAt: expiresAt - 20_000,
              expiresAt,
              options: [
                { id: 'allow', label: 'Allow once' },
                { id: 'deny', label: 'Deny' },
              ],
            }),
          ),
        ),
        inputRevision: 'rev-1',
        invocationRef: await session.resources.publish(
          'managed-invocation',
          Buffer.from('{"toolCallId":"call-1"}', 'utf8'),
        ),
        attemptId: 'att-1',
        routeRef: await session.resources.publish(
          'managed-route',
          Buffer.from('{"model":"qwen3-coder-plus"}', 'utf8'),
        ),
      },
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    return session;
  }

  async function endAction(
    session: ManagedSession,
    state: 'decided' | 'expired' | 'cancelled',
  ): Promise<void> {
    const decisionRef =
      state === 'decided'
        ? await session.resources.publish(
            'managed-decision',
            Buffer.from('{"optionId":"deny"}', 'utf8'),
          )
        : null;
    await session.authority.resolveAction(
      {
        operation: 'resolveAction',
        commandId: `resolveAction:${ACTION_ID}:${state}`,
        sessionKey: session.authority.sessionHeader.sessionKey,
        contentDigest: decisionRef?.digest ?? DIGEST,
      },
      state === 'decided'
        ? { requestId: ACTION_ID, state: 'decided', decisionRef: decisionRef! }
        : { requestId: ACTION_ID, state, decisionRef: null },
    );
  }

  it('settles parked executions under their original ids and reports ready', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValue({
        executionStatus: 'success',
        responseParts: [{ text: 'done' }],
      } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[0]).toBe(EXECUTION_ID);
      // The continuation asks for one evidence read when the record is still
      // UNKNOWN (the sixth argument is the reconcile-once flag).
      expect(execute.mock.calls[0]?.[5]).toBe(true);
      expect(recovered!.report).toMatchObject({
        phase: 'results_ready',
        checkpointId: replacement.authority.latestCheckpoint?.checkpointId,
        activationId: replacement.activation.activationId,
        executions: [
          {
            functionCallId: 'call-1',
            toolName: 'write_file',
            executionCallId: EXECUTION_ID,
            runtimeSessionId: PROMPT_ID,
            outcome: 'known',
            status: { state: 'settled' },
          },
        ],
      });
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'results_ready',
        );
      }
      const projected = await replacement.sink.project();
      const toolResult = projected.find(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(toolResult).toBeDefined();
    } finally {
      await replacement.close();
    }
    expect(acquire).toHaveBeenCalled();
  });

  it('drives each parked execution under its own id and arguments', async () => {
    const EXECUTION_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await parkAtAwaitRuntime('write_file', false, false, true, EXECUTION_2);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockResolvedValueOnce({
        executionStatus: 'success',
        responseParts: [{ text: 'done' }],
      })
      .mockResolvedValueOnce({
        executionStatus: 'error',
        responseParts: [{ text: 'Cannot write 1.txt' }],
        error: { message: 'Read-only filesystem', type: 'EROFS' },
      });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      // Each execution re-dispatches under its own id with its own arguments.
      expect(execute.mock.calls.map((call) => call[0])).toEqual([
        EXECUTION_ID,
        EXECUTION_2,
      ]);
      expect(
        execute.mock.calls.map(
          (call) =>
            (JSON.parse(String(call[1])) as { input: { file_path: string } })
              .input.file_path,
        ),
      ).toEqual(['0.txt', '1.txt']);
      expect(
        recovered!.report.executions.map((execution) => [
          execution.executionCallId,
          execution.outcome,
        ]),
      ).toEqual([
        [EXECUTION_ID, 'known'],
        [EXECUTION_2, 'known'],
      ]);
      const results = (await replacement.sink.project())
        .filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        )
        .map((entry) => entry.message?.parts?.[0]?.functionResponse);
      expect(results).toMatchObject([
        { id: 'call-1', response: { executionStatus: 'success' } },
        {
          id: 'call-2',
          response: {
            executionStatus: 'error',
            error: 'Cannot write 1.txt',
            runtimeError: { message: 'Read-only filesystem', type: 'EROFS' },
          },
        },
      ]);
    } finally {
      await replacement.close();
    }
  });

  it('keeps the execution parked when the Runtime returns an unsupported result part', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ functionCall: { name: 'write_file', args: {} } }],
    });
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toThrow('Runtime returned an unsupported tool result.');
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization).toMatchObject({
        status: 'runnable',
        checkpoint: { continuation: { phase: 'await_runtime' } },
      });
      expect(await replacement.sink.project()).not.toContainEqual(
        expect.objectContaining({
          daemonPromptId: PROMPT_ID,
          type: 'tool_result',
        }),
      );
    } finally {
      await replacement.close();
    }
  });

  it('re-attaches the Runtime Session when nothing is left to drive', async () => {
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      // Nothing to re-dispatch, but the dead owner's Runtime Session still
      // pins the Workspace — the takeover must hold it so the terminal route
      // can hand it back.
      expect(recovered).toBeDefined();
      expect(recovered!.acquiredRuntime).toBe(true);
      expect(acquire).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('reports parked executions without dispatching on a passive load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'execute')
      .mockRejectedValue(new Error('must not dispatch'));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
      expect(recovered).toBeDefined();
      expect(execute).not.toHaveBeenCalled();
      // The adoption is held for the cancel route: loading never releases it.
      expect(release).not.toHaveBeenCalled();
      // A passive load only reads: nothing may be journaled for the prompt.
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      expect(recovered!.report).toMatchObject({
        phase: 'await_runtime',
        executions: [
          {
            executionCallId: EXECUTION_ID,
            outcome: 'known',
            status: { state: 'prepared' },
          },
        ],
      });
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'await_runtime',
        );
      }
    } finally {
      await replacement.close();
    }
  });

  it.each([undefined, { state: 'unknown' } as const])(
    'reports an execution the Broker cannot account for as unknown (%s)',
    async (status) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue(
        status,
      );
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        );
        expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
        expect(release).not.toHaveBeenCalled();
        expect(recovered!.report.executions).toEqual([
          expect.objectContaining({
            executionCallId: EXECUTION_ID,
            outcome: 'unknown',
          }),
        ]);
        // A passive load only reads: nothing may be journaled for the prompt.
        expect(
          (await replacement.sink.project()).filter(
            (entry) =>
              entry.daemonPromptId === PROMPT_ID &&
              entry.type === 'tool_result',
          ),
        ).toHaveLength(0);
      } finally {
        await replacement.close();
      }
    },
  );

  it('keeps the terminal fence of an abandoned execution in the report', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      // A terminally fenced record keeps its distinction instead of
      // folding away: the outcome reads known, so the coordinator can
      // cancel over it, and the broker line itself stays acceptably
      // cancelled by the stop step's stopComplete predicate.
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      expect(recovered.drivable).toBe(true);
    } finally {
      await replacement.close();
    }
  });

  it('settles an all-abandoned park whose runtime acquire is refused as lost', async () => {
    // #17542: an out-of-band termination leaves the binding LOST with loss
    // evidence but no writer-stop proof, so no replacement may be
    // provisioned and acquire answers runtime_broker_runtime_lost. The
    // generation's executions are already terminally abandoned; the
    // takeover must read them from the durable ledger without a live
    // session and report them known so the coordinator can cancel over
    // them, instead of failing the load into an endless park.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      // The coordinator drives the cancellation over the abandoned fence;
      // continuation stays blocked by the settled-state requirement, not
      // by this marker.
      expect(recovered.drivable).toBe(true);
      // The skipped adopt acquired nothing: no lease is owed and the passive
      // path runs no compensation release.
      expect(recovered.acquiredRuntime).toBe(false);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('preserves settled and abandoned outcomes from the same lost generation', async () => {
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockImplementation(async (id, options) =>
        id === EXECUTION_ID
          ? {
              state: 'settled',
              ...(options?.includeResult
                ? {
                    executionStatus: 'success',
                    settled: {
                      executionStatus: 'success',
                      responseParts: [{ text: 'written before loss' }],
                    },
                  }
                : {}),
            }
          : { state: 'abandoned' },
      );
    const replacement = await open('boot-2', false);
    try {
      const result = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(status.mock.calls).toEqual([[EXECUTION_ID], ['exec-2']]);
      expect(
        result.report.executions.map((execution) => execution.status),
      ).toEqual([{ state: 'settled' }, { state: 'abandoned' }]);
      expect(result.acquiredRuntime).toBe(false);
      expect(result.drivable).toBe(true);

      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...stopped.settledResults.keys()]).toEqual([EXECUTION_ID]);
      expect([...stopped.unobserved]).toEqual(['exec-2']);
      expect(
        await settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          ...stopped,
        }),
      ).toBe('settled');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      const responses = journaled.flatMap(
        (entry) =>
          entry.message?.parts
            ?.map((part) => part.functionResponse?.response)
            .filter(Boolean) ?? [],
      );
      expect(responses).toEqual([
        expect.objectContaining({ output: 'written before loss' }),
        expect.objectContaining({ executionStatus: 'unknown' }),
      ]);
      const after = await replacement.authority.harnessRunAuthorization();
      expect(after.status).toBe('runnable');
      if (after.status === 'runnable') {
        expect(after.checkpoint.continuation.phase).toBe('results_ready');
      }
    } finally {
      await replacement.close();
    }
  });

  it('settles a lost batch whose pending executions all read settled', async () => {
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      const result = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(
        result.report.executions.map((execution) => execution.status),
      ).toEqual([{ state: 'settled' }, { state: 'settled' }]);
      expect(result.drivable).toBe(true);
      expect(result.acquiredRuntime).toBe(false);
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when a parked execution has an unknown outcome', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'unknown',
    });
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when a parked execution is still executing', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'executing',
    });
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when an unknown sibling accompanies an abandoned execution', async () => {
    // The abandoned fence proves nothing about the sibling whose outcome is
    // still unknown, so the whole load keeps the lost refusal rather than
    // cancelling over a possibly-live writer.
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId: string) =>
        executionCallId === EXECUTION_ID
          ? { state: 'abandoned' }
          : { state: 'unknown' },
    );
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when a durable status read faults', async () => {
    // A read that cannot answer is not an abandoned proof: the lost branch
    // folds the fault into the captured refusal and parks, fail-closed.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
      new Error('broker transport fault'),
    );
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps the lost refusal when no execution is pending', async () => {
    // With no pending execution there is no Broker record to read, so the
    // refusal stands before any per-execution check and the load parks rather
    // than settling over the lost generation.
    await parkAtAwaitRuntime('write_file', false, true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(503, 'runtime_broker_runtime_lost'),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toMatchObject({
        status: 503,
        code: 'runtime_broker_runtime_lost',
      });
    } finally {
      await replacement.close();
    }
  });

  it('reconciles each parked execution once on a passive load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
    const status = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValue({ state: 'settled', executionStatus: 'cancelled' });
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      // The dead owner left the record UNKNOWN: the read must ask the
      // original Runtime for its evidence, not read the stale state back.
      expect(status).toHaveBeenCalledWith(EXECUTION_ID, { reconcile: true });
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'settled' },
        }),
      ]);
    } finally {
      await replacement.close();
    }
  });

  it.each([
    new HostedWorkspaceBrokerRejection(
      409,
      'runtime_execution_evidence_unavailable',
    ),
    new HostedWorkspaceBrokerRejection(503, 'runtime_reconciliation_required'),
  ])(
    'reports an execution whose evidence cannot be read as unknown (%s)',
    async (refusal) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
        refusal,
      );
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        );
        // The Broker proved neither commit nor non-commit: the takeover must
        // report the outcome unknown rather than fail the load as a fault.
        expect(recovered.report.executions).toEqual([
          expect.objectContaining({
            executionCallId: EXECUTION_ID,
            outcome: 'unknown',
          }),
        ]);
      } finally {
        await replacement.close();
      }
    },
  );

  it('reports a parked execution reconciliation cannot settle as unknown', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockRejectedValue(
      new HostedWorkspaceBrokerExecutionUnresolved(),
    );
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'unknown',
        }),
      ]);
      expect(recovered.drivable).toBe(false);
      // Acceptance unknown is never a settled effect: nothing is journaled.
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it('keeps an abandoned execution in a continuation report', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockRejectedValue(
      new HostedWorkspaceBrokerRejection(
        409,
        'runtime_broker_execution_unknown',
        { terminal: true },
      ),
    );
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'abandoned' },
        }),
      ]);
      expect(recovered.drivable).toBe(false);
    } finally {
      await replacement.close();
    }
  });

  it('declines a turn without a Runtime checkpoint as model_start', async () => {
    const session = await open('boot-1', true);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({ kind: 'declined', reason: 'model_start' });
    } finally {
      await session.close();
    }
  });

  it('refuses Runtime takeover at a runnable model-start checkpoint for the same turn', async () => {
    await parkAtAwaitAction();
    const replacement = await open('boot-2', false);
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    try {
      await endAction(replacement, 'decided');
      await createManagedHarnessHandle(replacement).resolveDurableWait();
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization).toMatchObject({
        status: 'runnable',
        checkpoint: {
          identity: { turnId: PROMPT_ID },
          continuation: { phase: 'model_output_committed' },
        },
      });
      const input = {
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
      };
      await expect(
        recoverHostedRuntimeTurn({ ...input, passive: true }),
      ).rejects.toThrow('Parked at model start (model_output_committed)');
      const outcome = await recoverHostedRuntimeTurn({
        ...input,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'model_start',
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('answers a settled Turn as inapplicable on both load shapes', async () => {
    // A Turn written turn_settled completed: a decline would be recorded
    // as a false terminal the coordinator stamps failed (R8-2). The
    // journal is what it is — on both load shapes the kernel answers
    // inapplicable so the plain attach re-attaches and the daemon's own
    // projection writes the terminal record below.
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'runnable',
      checkpoint: {
        identity: {
          turnId: PROMPT_ID,
          promptId: PROMPT_ID,
          checkpointId: 'checkpoint-turn-settled',
        },
        attempt: {},
        continuation: { phase: 'turn_settled' },
        approval: null,
        output: {},
        followUp: {},
        runtime: {},
        tools: { items: [] },
      },
    } as never);
    try {
      for (const passive of [false, true]) {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        expect(outcome.kind).toBe('inapplicable');
      }
    } finally {
      await replacement.close();
    }
  });

  it('rejects a transiently blocked checkpoint instead of declining it', async () => {
    // A store blip while reading the timed checkpoint erases into the
    // same `blocked` status as a durable parse verdict; only the durable
    // verdicts may go terminal.
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    const authorization = vi
      .spyOn(replacement.authority, 'harnessRunAuthorization')
      .mockResolvedValue({
        status: 'blocked',
        reason: 'missing_state',
        message: 'the HTTP Managed Session writer is not active.',
      } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toThrow();
      expect(authorization).toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it.each([
    {
      name: 'a checkpoint-less journal stays terminal',
      authorization: { status: 'blocked', reason: 'missing_checkpoint' },
    },
    {
      name: 'a durably absent checkpoint state stays terminal',
      authorization: { status: 'blocked', reason: 'missing_state' },
    },
  ])('declines $name', async ({ authorization: blockedVerdict }) => {
    // missing_checkpoint is only produced by a permanent journal shape,
    // and a bare missing_state (no store-error message) is a durable
    // absence — neither can change on retry, so both decline; only an
    // erased store failure (missing_state WITH the authority's message)
    // may stay retriable.
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue(blockedVerdict as never);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
    } finally {
      await replacement.close();
    }
  });

  it.each([true, false])(
    'answers inapplicable for an approval wait the user owns (passive=%s)',
    async (passive) => {
      // The decision belongs to the user, never to a takeover: declining
      // would write the Turn failed while the answer is still deliverable
      // (G3), so BOTH loads answer inapplicable and let the plain attach
      // carry the approval flow (bounded by the approval timeout).
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      try {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        expect(outcome.kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it.each([undefined, 'requested'])(
    'answers inapplicable only while the durable action record charts requested (state=%s)',
    async (durableState) => {
      // The approval branch reads the DURABLE action record, not the
      // stale checkpoint copy (P1-2): while the record stays requested,
      // the wait the user owns is unanswered.
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      vi.spyOn(replacement.authority, 'action').mockReturnValue(
        (durableState === undefined
          ? undefined
          : { state: durableState }) as never,
      );
      try {
        const outcome = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        });
        expect(outcome.kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it.each(['expired', 'cancelled'])(
    'throws for a durable wait that ended without a decision (state=%s)',
    async (durableState) => {
      await parkAtAwaitRuntime();
      const replacement = await open('boot-2', false);
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue({
        status: 'runnable',
        checkpoint: {
          identity: {
            turnId: PROMPT_ID,
            promptId: PROMPT_ID,
            checkpointId: 'checkpoint-await-action',
          },
          attempt: {},
          continuation: { phase: 'await_action' },
          approval: { state: 'requested', requestId: 'request-1' },
          output: {},
          followUp: {},
          runtime: {},
          tools: { items: [] },
        },
      } as never);
      vi.spyOn(replacement.authority, 'action').mockReturnValue({
        state: durableState,
      } as never);
      try {
        await expect(
          recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: true,
          }),
        ).rejects.toThrow('ended without a decision');
      } finally {
        await replacement.close();
      }
    },
  );

  it('declines a decided wait whose checkpoint the drive cannot resume', async () => {
    // Advance a real decided wait through its gate, then keep a schema-valid
    // stale authorization visible to exercise the typed continuation decline.
    await parkAtAwaitAction();
    const replacement = await open('boot-2', false);
    try {
      await endAction(replacement, 'decided');
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('Expected runnable approval checkpoint');
      expect(authorization.checkpoint.continuation.phase).toBe('await_action');
      const previousCheckpointId =
        replacement.authority.latestCheckpoint!.checkpointId;
      vi.spyOn(
        replacement.authority,
        'harnessRunAuthorization',
      ).mockResolvedValue(authorization);
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
      expect(replacement.authority.latestCheckpoint!.checkpointId).not.toBe(
        previousCheckpointId,
      );
      const committed = await replacement.authority.readParsedCheckpointState();
      if (!committed?.ok)
        throw new Error('Expected readable advanced checkpoint');
      expect(committed.checkpoint.continuation.phase).toBe(
        'model_output_committed',
      );
    } finally {
      await replacement.close();
    }
  });

  it('stays retriable for a model-round wait on a cancellation load', async () => {
    // R11 narrowing: a plain attach on this shape stands a Session no
    // settlement route can pay — no live waiter, no projection. The
    // cancellation side throws into the route's retriable refusal instead
    // of minting it; the drive side keeps its typed model_start decline.
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({ status: 'initial' } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('first model round');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { passive: false, expected: 'throw' },
    { passive: true, expected: 'inapplicable' },
  ])(
    'stays retriable for an unproven blocked reason at the final re-read (passive=$passive)',
    async ({ passive, expected }) => {
      // A reason this file does not know is not proven durable: the drive
      // side may only keep its retriable refusal, mirroring the pre-settle
      // read — a cause erased into 'unresolved_after_settle' would
      // terminalize what could be a transient store glitch.
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
        state: 'prepared',
      });
      vi.spyOn(HostedWorkspaceBroker.prototype, 'release').mockResolvedValue();
      if (!passive)
        vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: 'written' }],
        } as never);
      const replacement = await open('boot-2', false);
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let calls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        calls += 1;
        if (calls === 2)
          return Promise.resolve({
            status: 'blocked',
            reason: 'a_future_blocked_reason',
          } as never);
        return original();
      });
      try {
        const outcome = recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive,
        });
        if (expected === 'throw')
          // A throw, never a terminal decline: the exact producer's text
          // may vary (the handle re-checks too), the retriable semantics
          // may not.
          await expect(outcome).rejects.toThrow('a_future_blocked_reason');
        else expect((await outcome).kind).toBe('inapplicable');
      } finally {
        await replacement.close();
      }
    },
  );

  it('stays retriable for a durable verdict on a cancellation load', async () => {
    // R11 narrowing: a durably blocked checkpoint cannot be driven and no
    // plain attach settles it — the cancellation side throws into the
    // route's retriable refusal (never terminally), while the drive side
    // declines with the typed checkpoint_blocked reason.
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'opaque_state',
    } as never);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('durably blocked');
    } finally {
      await replacement.close();
    }
  });

  it('declines a durable blocked checkpoint verdict deterministically', async () => {
    await parkAtAwaitRuntime();
    const replacement = await open('boot-2', false);
    vi.spyOn(
      replacement.authority,
      'harnessRunAuthorization',
    ).mockResolvedValue({
      status: 'blocked',
      reason: 'opaque_state',
    } as never);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
    } finally {
      await replacement.close();
    }
  });

  it('refuses a runnable checkpoint parked under another turn', async () => {
    // The parked checkpoint is runnable, but its turnId is not the prompt the
    // takeover names — the recovery must decline instead of reporting a
    // snapshot for a turn it never inspected.
    await parkAtAwaitRuntime();
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: '99999999-9999-4999-8999-999999999999',
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'unresolved_after_settle',
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it.each([false, true])(
    'keeps quiescing recovery retryable without executing tools (lease already held: %s)',
    async (leaseAlreadyHeld) => {
      await parkAtAwaitRuntime();
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
      const replacement = await open('boot-2', false);
      try {
        const checkpoint =
          await replacement.authority.harnessRunAuthorization();
        const sequence = replacement.authority.committedSequence;
        const cause = await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
          canStart: () => false,
          leaseAlreadyHeld,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(cause).toBeInstanceOf(HostedRecoveryQuiescingError);
        expect(cause).not.toBeInstanceOf(RecoveryDeclined);
        expect(cause).toHaveProperty('message', 'The Harness is quiescing.');
        expect(execute).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(leaseAlreadyHeld ? 0 : 1);
        expect(replacement.authority.committedSequence).toBe(sequence);
        expect(await replacement.authority.harnessRunAuthorization()).toEqual(
          checkpoint,
        );
      } finally {
        await replacement.close();
      }
    },
  );

  it('declines to re-dispatch a parked execution whose intent is missing', async () => {
    // No tool.intent: the recovery cannot rebuild the original arguments, so
    // it must decline rather than dispatch a tool with nothing behind it.
    await parkAtAwaitRuntime('write_file', false, false, false);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'batch_not_durable',
      });
      expect(execute).not.toHaveBeenCalled();
      // Missing ownership evidence is refused before acquiring a Runtime.
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('cancels parked executions without settling them', async () => {
    await parkAtAwaitRuntime(
      'write_file',
      false,
      false,
      true,
      undefined,
      'hooks-old-owner',
    );
    let stopped = false;
    const order: string[] = [];
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async function (this: HostedWorkspaceBroker) {
        expect(this.runtimeSessionId).toBe('hooks-old-owner');
        order.push('status');
        return { state: stopped ? 'settled' : 'executing' };
      },
    );
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockImplementation(async function (this: HostedWorkspaceBroker) {
        expect(this.runtimeSessionId).toBe('hooks-old-owner');
        order.push('cancel');
        stopped = true;
      });
    const replacement = await open('boot-2', false);
    try {
      const { broker, unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(broker.runtimeSessionId).toBe('hooks-old-owner');
      expect(unobserved.size).toBe(0);
      expect(cancel).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledWith(EXECUTION_ID);
      // Issuing the cancel is not proof of the stop: a status read must
      // observe the terminal state after it.
      expect(order[order.length - 1]).toBe('status');
      expect(order.indexOf('cancel')).toBeGreaterThan(-1);
      expect(order.indexOf('cancel')).toBeLessThan(order.lastIndexOf('status'));
      // …and the wait must not settle anything into the Session history.
      const projected = await replacement.sink.project();
      expect(
        projected.filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(
        authorization.status === 'runnable' &&
          authorization.checkpoint.tools?.items.some(
            (item) => item.state === 'in_progress',
          ),
      ).toBe(true);
    } finally {
      await replacement.close();
    }
  });

  it('refuses to re-dispatch a parked Shell execution on a continuation load', async () => {
    await parkAtAwaitRuntime('run_shell_command');
    const acquire = vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire');
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'shell_in_flight',
      });
      expect(acquire).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('derives a parked Shell owner Broker identity under the mapped wake id', async () => {
    // A shell-profile wake turn parks under a colon-bearing logical id:
    // the owner its recovery Broker takes is the mapped path-safe id the
    // tool turn acquired under, never the raw one.
    const wakePromptId = 'arun_x:input';
    const session = await open('boot-1', true, 'hosted-workspace-shell/1');
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'run it' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from('{}'),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: wakePromptId,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: wakePromptId,
        turnId: wakePromptId,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    const definitionRef = await session.resources.publish(
      'managed-tool-definition',
      Buffer.from(JSON.stringify({ name: 'run_shell_command' })),
    );
    const activation = session.activation;
    const argsRef = await session.resources.publish(
      'managed-tool-args',
      Buffer.from(
        JSON.stringify({
          toolName: 'run_shell_command',
          input: { command: 'cat x' },
        }),
      ),
    );
    await authority.appendExecutionEvent(
      {
        operation: 'toolIntent',
        commandId: `tool-intent:${EXECUTION_ID}`,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: argsRef.digest,
      },
      (sequence) => ({
        v: 1,
        sequence,
        eventId: `tool-intent:${EXECUTION_ID}`,
        sessionKey: authority.sessionHeader.sessionKey,
        kind: 'tool.intent',
        occurredAt: Date.now(),
        subject: {
          type: 'activation',
          scopeId: activation.activationId,
          ...activation,
        },
        payload: {
          executionCallId: EXECUTION_ID,
          batchId: 'batch-1',
          ordinal: 0,
          toolDefinitionRef: definitionRef,
          argsRef,
          outcomeSource: 'runtime',
        },
      }),
      { class: 'harness', activation },
    );
    await harness.commitAwaitRuntimeBatch(
      [
        {
          functionCallId: 'call-1',
          toolName: 'run_shell_command',
          executionCallId: EXECUTION_ID,
          invocationBindingId: EXECUTION_ID,
          capabilityVersion: 'workspace-capability/1',
          policyVersion: 'preapproved-workspace-tools/1',
          mediaVersion: null,
          modelMessageId: 'message-1',
          partIndex: 0,
          ordinal: 0,
          inputDigest: DIGEST,
          progressCursor: null,
          attemptId: 'attempt-1',
          routeRef: argsRef,
        },
      ],
      { turnId: wakePromptId, promptId: wakePromptId },
    );
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const { broker } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: wakePromptId,
        brokerOptions,
      });
      expect(broker.runtimeSessionId).toBe(
        hostedRuntimeSessionId(wakePromptId),
      );
      expect(broker.runtimeSessionId).toMatch(/^wake-[0-9a-f]{64}$/);
      expect(broker.runtimeSessionId).not.toBe(wakePromptId);
    } finally {
      await replacement.close();
    }
  });

  it('takes a turn killed between the tool call and its result out of the durable wait', async () => {
    // The H5/F5 follow-up witness: a channel turn died with its Shell
    // execution in flight, and settling only its terminal record wedged
    // the Session — `await_runtime` is not a model-start phase.
    await parkAtAwaitRuntime('run_shell_command');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const parked = await replacement.authority.harnessRunAuthorization();
      expect(
        parked.status === 'runnable' && parked.checkpoint.continuation.phase,
      ).toBe('await_runtime');
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      // The assistant's functionCall meets a cancelled functionResponse,
      // or the resumed thread's next model round is malformed.
      const projected = await replacement.sink.project();
      const response = projected
        .filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        )
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse)
        .find(Boolean);
      expect(response).toMatchObject({
        id: 'call-1',
        name: 'run_shell_command',
      });
      expect(response?.response).toMatchObject({
        executionStatus: 'cancelled',
      });
      // The durable wait is gone: the phase the next turn reads starts a
      // model request again.
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable')
        expect(
          HARNESS_MODEL_START_PHASES.has(
            authorization.checkpoint.continuation.phase,
          ),
        ).toBe(true);
      // The lease hands back only after the caller's terminal record is
      // durable, so it is not this helper's to release.
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('drops the interrupted turn’s pending file-history obligation', async () => {
    await parkAtAwaitRuntime('write_file', true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back even on a retry that already left the wait', async () => {
    // A settlement split across attempts — the first pass stopped and
    // settled the executions, the second's checkpoint says model-start —
    // still owes the dead turn's runtime session, or the F9 lease leak
    // returns on exactly that shape (R6/R8 P1).
    await parkAtAwaitRuntime('write_file', false, true);
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(status).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('owns only the interrupted turn it names', async () => {
    await parkAtAwaitRuntime();
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: '44444444-4444-4444-8444-444444444444',
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'ready' });
      expect(status).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('keeps a turn with the recovery fleet when the stop cannot be proven', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'unknown',
    });
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow('unknown');
      // Nothing settles on the refused path.
      const projected = await replacement.sink.project();
      expect(
        projected.filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it('refuses the settle whose own park verification faulted after the stop', async () => {
    // R9-2: the settle re-reads the authorization after a stop loop that
    // can block for 30 s per execution — a transient Store fault there
    // journaled nothing, so the settle is a retry-inviting failure, never
    // a completed one the tail and the caller's terminal record may build
    // on.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
    });
    const replacement = await open('boot-2', false);
    try {
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        // The outer verdict and the stop's read pass; the settle's own
        // re-read is the one that faults.
        if (authorizationReads === 3)
          return {
            status: 'blocked',
            reason: 'missing_state',
            message: 'Session Store answered 503',
          } as never;
        return original.call(this);
      });
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow(
        'Interrupted turn settle cannot verify the park (authorization not runnable).',
      );
      // Nothing settled on the refused path: no tool_result, and the
      // parked checkpoint still waits for the retry.
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it('answers an unobserved execution’s owed call with the honest unknown when the settle journaled nothing', async () => {
    // R9-3: the stop accepted the Broker's terminal fence — no stop was
    // observed — and the settle's own re-read saw the checkpoint name a
    // different Turn, a legitimate noop that journaled nothing. The
    // abandoned-call tail still owes the dead Turn's dangling
    // functionCall an answer, and it must not certify the cancellation
    // nobody witnessed.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const replacement = await open('boot-2', false);
    try {
      // The assistant's durable functionCall the parked checkpoint points
      // at: the tail re-derives what the dead Turn owes from the journal.
      await replacement.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'write_file',
                args: { file_path: '0.txt', content: 'x' },
              },
            },
          ],
        },
      });
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        const verdict = await original.call(this);
        // The settle's own re-read: the checkpoint moved to a different
        // Turn during the stop.
        if (authorizationReads === 3 && verdict.status === 'runnable')
          return {
            ...verdict,
            checkpoint: {
              ...verdict.checkpoint,
              identity: {
                ...verdict.checkpoint.identity,
                turnId: '44444444-4444-4444-8444-444444444444',
              },
            },
          };
        return verdict;
      });
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
    } finally {
      await replacement.close();
    }
  });

  it('answers a mixed batch per item: the fenced execution unknown, the witnessed stop cancelled', async () => {
    // R11-2: the abandoned-call tail's per-item discrimination has no
    // other mixed-batch witness — flattening it to a batch-level flag
    // would certify "could not be observed" for a stop that WAS
    // witnessed, the inverse of the harm this PR exists to fix.
    await parkAtAwaitRuntime('write_file', false, false, true, 'exec-2');
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId) =>
        ({
          state: executionCallId === EXECUTION_ID ? 'abandoned' : 'settled',
        }) as never,
    );
    const replacement = await open('boot-2', false);
    try {
      // The assistant's durable functionCalls the parked checkpoint points
      // at: the tail re-derives what the dead Turn owes from the journal.
      await replacement.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'hosted-harness/1',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'assistant',
          parts: [
            {
              functionCall: {
                id: 'call-1',
                name: 'write_file',
                args: { file_path: '0.txt', content: 'x' },
              },
            },
            {
              functionCall: {
                id: 'call-2',
                name: 'write_file',
                args: { file_path: '1.txt', content: 'x' },
              },
            },
          ],
        },
      });
      const original =
        LocalManagedSessionAuthority.prototype.harnessRunAuthorization;
      let authorizationReads = 0;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'harnessRunAuthorization',
      ).mockImplementation(async function (this: LocalManagedSessionAuthority) {
        authorizationReads += 1;
        const verdict = await original.call(this);
        // The settle's own re-read: the checkpoint moved to a different
        // Turn during the stop, so the settle journaled nothing and the
        // tail owes both calls.
        if (authorizationReads === 3 && verdict.status === 'runnable')
          return {
            ...verdict,
            checkpoint: {
              ...verdict.checkpoint,
              identity: {
                ...verdict.checkpoint.identity,
                turnId: '44444444-4444-4444-8444-444444444444',
              },
            },
          };
        return verdict;
      });
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      const byCall = new Map(
        journaled
          .flatMap((entry) => entry.message?.parts ?? [])
          .map((part) => [
            part.functionResponse?.id,
            part.functionResponse?.response as
              | Record<string, unknown>
              | undefined,
          ]),
      );
      const fenced = byCall.get('call-1');
      expect(fenced?.['executionStatus']).toBe('unknown');
      expect(String(fenced?.['error'])).toContain('could not be observed');
      const witnessed = byCall.get('call-2');
      expect(witnessed?.['executionStatus']).toBe('cancelled');
      expect(String(witnessed?.['error'])).toContain('The tool call never ran');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { message: 'Session Store answered 503', errorClass: Error },
    { message: undefined, errorClass: RecoveryDeclined },
  ])(
    'refuses to settle over a checkpoint it cannot verify (message=$message)',
    async ({ message, errorClass }) => {
      // A faulting Store read erases into a blocked/missing_state verdict;
      // treated as "no wait", the settlement would report a live execution
      // cancelled and wedge the Session it claims to unblock (R4 P1). The
      // transient shape is an ordinary fault the caller may retry; only a
      // durable verdict declines outright (R6 P1).
      await parkAtAwaitRuntime();
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
      const replacement = await open('boot-2', false);
      try {
        vi.spyOn(
          replacement.authority,
          'harnessRunAuthorization',
        ).mockResolvedValue({
          status: 'blocked',
          reason: 'missing_state',
          ...(message === undefined ? {} : { message }),
        } as never);
        await expect(
          settleInterruptedTurnRuntime({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            toolProfile: true,
          }),
        ).rejects.toThrow(errorClass);
        expect(status).not.toHaveBeenCalled();
        expect(cancel).not.toHaveBeenCalled();
        const projected = await replacement.sink.project();
        expect(
          projected.filter(
            (entry) =>
              entry.daemonPromptId === PROMPT_ID &&
              entry.type === 'tool_result',
          ),
        ).toHaveLength(0);
      } finally {
        await replacement.close();
      }
    },
  );

  it('holds an interrupted turn that waits on its approval', async () => {
    // A durable approval outlives its owner: the helper neither settles
    // over it nor lets the caller block the Session — the approval's own
    // resolve route must stay usable (R4 P1).
    await parkAtAwaitAction();
    const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
    const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
    const release = vi.spyOn(HostedWorkspaceBroker.prototype, 'release');
    const replacement = await open('boot-2', false);
    try {
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      const parked = await replacement.authority.harnessRunAuthorization();
      expect(
        parked.status === 'runnable' && parked.checkpoint.continuation.phase,
      ).toBe('await_action');
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'held' });
      expect(status).not.toHaveBeenCalled();
      expect(cancel).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      // A held approval is not the dead marker the cleanup drops: the
      // Turn still owns its file history until the decision drives it,
      // and no tool result is faked while the answer is still owed.
      expect((await readHostedFileHistory(replacement))?.pendingTurn).toBe(
        PROMPT_ID,
      );
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
    } finally {
      await replacement.close();
    }
  });

  it.each(['decided', 'expired', 'cancelled'] as const)(
    'advances an approval that ended %s and answers the abandoned call',
    async (state) => {
      // R6 P1: the final Action outlives the dead owner — the wait must
      // advance and the turn settle, never hold again on the next attempt.
      await parkAtAwaitAction();
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const replacement = await open('boot-2', false);
      try {
        await commitHostedFileHistory(replacement, {
          schemaVersion: 1,
          state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
          pendingTurn: PROMPT_ID,
          pendingUndo: null,
        });
        await endAction(replacement, state);
        const runtime = await settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        });
        expect(runtime.kind).toBe('ready');
        if (runtime.kind !== 'ready')
          throw new Error('expected a ready verdict');
        // F9: the turn acquired its Workspace before it asked — the
        // verdict hands its promptId-named runtime session back for the
        // caller to release, exactly like the await_runtime arm.
        expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
        expect(status).not.toHaveBeenCalled();
        // The durable wait moved past await_action into a phase the
        // terminal record can advance from.
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status === 'runnable')
          expect(
            HARNESS_MODEL_START_PHASES.has(
              authorization.checkpoint.continuation.phase,
            ),
          ).toBe(true);
        // call-1 meets a cancelled response — and exactly once on retry.
        const owed = () =>
          replacement.sink
            .project()
            .then((projected) =>
              projected.filter(
                (entry) =>
                  entry.daemonPromptId === PROMPT_ID &&
                  entry.type === 'tool_result',
              ),
            );
        expect(await owed()).toHaveLength(1);
        expect(
          (await owed())[0]!.message?.parts?.[0]?.functionResponse?.response,
        ).toMatchObject({ executionStatus: 'cancelled' });
        expect(
          (await readHostedFileHistory(replacement))?.pendingTurn,
        ).toBeNull();
        await settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        });
        expect(await owed()).toHaveLength(1);
      } finally {
        await replacement.close();
      }
    },
  );

  it('expires an unanswered approval the interrupted owner stopped timing', async () => {
    // R6 P1: the original waiter's expiry timer died with the Harness, so
    // a still-requested Action whose durable deadline already passed must
    // expire here — a still-live deadline keeps holding.
    await parkAtAwaitAction(Date.now() - 1_000);
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      expect(replacement.authority.action(ACTION_ID)?.state).toBe('expired');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      // The abandoned call meets the same cancelled response the other
      // endings write.
      const response = (await replacement.sink.project())
        .filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        )
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse)
        .find(Boolean);
      expect(response?.response).toMatchObject({
        executionStatus: 'cancelled',
      });
    } finally {
      await replacement.close();
    }
  });

  it('holds an unanswered approval whose deadline still lives', async () => {
    await parkAtAwaitAction(Date.now() + 3_600_000);
    const replacement = await open('boot-2', false);
    try {
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).resolves.toEqual({ kind: 'held' });
      expect(replacement.authority.action(ACTION_ID)?.state).toBe('requested');
    } finally {
      await replacement.close();
    }
  });

  it('clears the pending marker on a retry that already left the wait', async () => {
    // First attempt stopped and settled the executions, then died before
    // the history cleanup: the retry's checkpoint is already results_ready,
    // and dropping the marker must not depend on the durable wait still
    // being there (R4 P1 retry arm).
    await parkAtAwaitRuntime('write_file', true);
    const replacement = await open('boot-2', false);
    try {
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
      });
      const settledAuthorization =
        await replacement.authority.harnessRunAuthorization();
      expect(
        settledAuthorization.status === 'runnable' &&
          settledAuthorization.checkpoint.continuation.phase,
      ).toBe('results_ready');
      await commitHostedFileHistory(replacement, {
        schemaVersion: 1,
        state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
        pendingTurn: PROMPT_ID,
        pendingUndo: null,
      });
      const status = vi.spyOn(HostedWorkspaceBroker.prototype, 'status');
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      // The retry owes the handback too, or exactly this shape re-leaks
      // the Workspace (R8 P1).
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(status).not.toHaveBeenCalled();
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back for a turn that died before its checkpoint bound its identity (F13)', async () => {
    // The acquire-first window: the tool owned the Workspace before any
    // checkpoint named the turn — a file-history marker is the durable
    // trace, and a release against a never-acquired session only ever
    // answers 404, which the caller already tolerates.
    const session = await open('boot-1', true);
    const harness = createManagedHarnessHandle(session);
    const authority = session.authority;
    const contentRef = await session.resources.publish(
      'managed-input',
      Buffer.from(JSON.stringify([{ type: 'text', text: 'write a file' }])),
    );
    const admissionRef = await session.resources.publish(
      'managed-admission',
      Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
    );
    await authority.submitInput(
      {
        operation: 'submitInput',
        commandId: PROMPT_ID,
        sessionKey: authority.sessionHeader.sessionKey,
        contentDigest: DIGEST,
      },
      {
        inputId: PROMPT_ID,
        turnId: PROMPT_ID,
        source: 'hosted-harness',
        contentRef,
        admissionRef,
        deadline: null,
        wakeReason: 'input',
      },
    );
    await harness.ensureRunnable();
    // The turn answered with its call and died while acquiring the
    // Workspace — before a checkpoint could name it.
    await session.sink.write({
      uuid: 'assistant-1',
      parentUuid: null,
      sessionId: SESSION_ID,
      timestamp: new Date().toISOString(),
      type: 'assistant',
      cwd: root,
      version: 'hosted-harness/1',
      daemonPromptId: PROMPT_ID,
      message: {
        role: 'assistant',
        parts: [
          {
            functionCall: {
              id: 'call-1',
              name: 'write_file',
              args: { file_path: '0.txt', content: 'x' },
            },
          },
        ],
      },
    });
    await commitHostedFileHistory(session, {
      schemaVersion: 1,
      state: { ownerSessionId: SESSION_ID, snapshots: [], files: {} },
      pendingTurn: PROMPT_ID,
      pendingUndo: null,
    });
    await session.close();
    resetManagedRuntimeDispatchGatesForTest();
    const replacement = await open('boot-2', false);
    try {
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: false,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      expect(
        (await readHostedFileHistory(replacement))?.pendingTurn,
      ).toBeNull();
    } finally {
      await replacement.close();
    }
  });

  it('hands the runtime back when the settlement itself split across attempts', async () => {
    // The F9 retry shape, verbatim: the first call advanced the wait and
    // died inside the answer writes; the second one's checkpoint is no
    // longer await_action, so the handback must not be keyed on the phase
    // (R8 P1). The cancelled response is written exactly once.
    await parkAtAwaitAction();
    const replacement = await open('boot-2', false);
    try {
      await endAction(replacement, 'decided');
      const writes = vi.spyOn(replacement.sink, 'write');
      writes.mockRejectedValueOnce(new Error('store flap'));
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
        }),
      ).rejects.toThrow('store flap');
      const mid = await replacement.authority.harnessRunAuthorization();
      expect(
        mid.status === 'runnable' && mid.checkpoint.continuation.phase,
      ).toBe('model_output_committed');
      writes.mockRestore();
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
      });
      expect(runtime.kind).toBe('ready');
      if (runtime.kind !== 'ready') throw new Error('expected a ready verdict');
      expect(runtime.broker?.runtimeSessionId).toBe(PROMPT_ID);
      const owed = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(owed).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  it('omits an oversized settled output instead of failing the load', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'x'.repeat(2 * 1024 * 1024) }],
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      expect(recovered!.report.phase).toBe('results_ready');
      const projected = await replacement.sink.project();
      const result = projected.find(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(JSON.stringify(result)).toContain('outputOmitted');
    } finally {
      await replacement.close();
    }
  });

  it.each([
    { toolName: 'write_file', resident: false },
    { toolName: 'read_file', resident: false },
    { toolName: 'read_file', resident: true },
    { toolName: 'glob', resident: false },
  ])(
    'bounds an oversized recovered $toolName output without replaying it again (resident=$resident)',
    async ({ toolName, resident }) => {
      const readFileInput = resident
        ? { file_path: '0.txt' }
        : { file_path: '0.pdf', pages: '1-3' };
      await parkAtAwaitRuntime(
        toolName,
        false,
        false,
        true,
        undefined,
        PROMPT_ID,
        readFileInput,
      );
      const paths = Array.from(
        { length: 100 },
        (_, index) => 'nested/'.repeat(120) + `file-${index}.ts`,
      );
      vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
      // The digest is the one the Runtime reports, not a stubbed getter: the
      // acquire above is mocked, so the fixture answers the capability route
      // the same way production resolves it.
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              harnessSessionId: SESSION_ID,
              scope: {
                tenantId: 'tenant',
                workspaceId: 'workspace',
                workspaceGeneration: '1',
                capabilityDigest: resident
                  ? RESIDENT_WORKSPACE_CAPABILITY_DIGEST
                  : WORKSPACE_CAPABILITY_DIGEST,
                isolationClass: resident ? 'workspace' : 'session',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockResolvedValue({
          executionStatus: 'success',
          responseParts: [{ text: paths.join('\n') }],
        } as never);
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive: false,
          }),
        );
        expect(recovered.report.phase).toBe('results_ready');
        expect(execute).toHaveBeenCalledTimes(1);
        const projected = await replacement.sink.project();
        const result = projected.find(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        );
        const limit =
          HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
          limit,
        );
        const response =
          result?.message?.parts?.[0]?.functionResponse?.response;
        expect(response?.['executionStatus']).toBe('success');
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status !== 'runnable')
          throw new Error('not runnable');
        const outcomeRef = authorization.checkpoint.tools?.items[0]?.outcomeRef;
        expect(outcomeRef).toBeDefined();
        const outcome = await replacement.resources.read(outcomeRef!);
        expect(outcome.byteLength).toBeLessThanOrEqual(limit);
        expect(
          JSON.parse(outcome.toString('utf8')).functionResponse.response,
        ).toEqual(response);
        if (toolName === 'glob') {
          expect(response?.['outputTruncated']).toBe(true);
          expect(response?.['outputOmitted']).toBeUndefined();
          expect(response?.['output']).toContain(paths[0]);
          expect(response?.['output']).not.toContain(paths.at(-1));
          expect(response?.['output']).toContain('Narrow the pattern or path.');
        } else {
          expect(response?.['outputOmitted']).toBe(true);
          expect(response?.['outputTruncated']).toBeUndefined();
          expect(JSON.stringify(response)).not.toContain(
            'Narrow the pattern or path.',
          );
          if (toolName === 'read_file') {
            expect(JSON.parse(execute.mock.calls[0][1])).toEqual({
              toolName: 'read_file',
              input: readFileInput,
            });
            expect(response?.['error']).toContain('offset/limit range');
            if (resident) {
              expect(response?.['error']).not.toContain('pages');
            } else {
              expect(response?.['error']).toContain('pages range for PDFs');
            }
          }
        }
      } finally {
        await replacement.close();
      }
    },
  );

  it.each([false, true])(
    'attempts cancellation but refuses a persistently unknown outcome (afterCancel=%s)',
    async (afterCancel) => {
      await parkAtAwaitRuntime();
      const status = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'status')
        .mockResolvedValue({ state: 'unknown' });
      if (afterCancel) status.mockResolvedValueOnce({ state: 'executing' });
      const cancel = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
        .mockResolvedValue();
      const release = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'release')
        .mockResolvedValue();
      const replacement = await open('boot-2', false);
      try {
        await expect(
          stopParkedRuntimeExecutions({
            session: replacement,
            promptId: PROMPT_ID,
            brokerOptions,
          }),
        ).rejects.toThrow('Runtime execution outcome is unknown.');
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(release).not.toHaveBeenCalled();
        const authorization =
          await replacement.authority.harnessRunAuthorization();
        expect(authorization.status).toBe('runnable');
        if (authorization.status === 'runnable')
          expect(authorization.checkpoint.continuation.phase).toBe(
            'await_runtime',
          );
      } finally {
        await replacement.close();
      }
    },
  );

  it('cancels an unknown execution only after its original Runtime proves a terminal stop', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ state: 'cancel_requested' })
      .mockResolvedValue({ state: 'settled' });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(EXECUTION_ID);
      expect(stopped.unobserved.size).toBe(0);
      expect(execute).not.toHaveBeenCalled();
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: stopped.unobserved,
      });
    } finally {
      await replacement.close();
    }
  });

  it('accepts a terminally abandoned record as cancellation-complete', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'abandoned',
    });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      // The Broker fenced the record permanently, so neither a cancel nor
      // the terminal poll could ever observe more: accepted without proof
      // of a stop, unlike a still-reconcilable unknown — and unlike the old
      // sentinel fold, never read back as "the Broker never knew it".
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).not.toHaveBeenCalled();
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable')
        expect(authorization.checkpoint.continuation.phase).toBe(
          'await_runtime',
        );
      // The fence ends the wait, but no stop was observed: the settle must
      // journal an honest unobservable outcome for it — never the cancelled
      // record a proved stop earns.
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
      const settled = await replacement.authority.harnessRunAuthorization();
      expect(settled.status).toBe('runnable');
      if (settled.status === 'runnable')
        expect(settled.checkpoint.continuation.phase).not.toBe('await_runtime');
    } finally {
      await replacement.close();
    }
  });

  it('journals a proved stop as cancelled with its owner', async () => {
    await parkAtAwaitRuntime();
    let stopped = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async () => ({ state: stopped ? 'settled' : 'executing' }),
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async () => {
        stopped = true;
      },
    );
    const replacement = await open('boot-2', false);
    try {
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      // The stop was observed: nothing lands in the unobserved set, and the
      // settle certifies the cancellation.
      expect(unobserved.size).toBe(0);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('cancelled');
      expect(String(response?.['error'])).toContain('cancelled with its owner');
    } finally {
      await replacement.close();
    }
  });

  it('settles a settled read_file above the inline limit through the stop Broker (R1-1)', async () => {
    await parkAtAwaitRuntime(
      'read_file',
      false,
      false,
      true,
      undefined,
      PROMPT_ID,
      { file_path: '0.pdf', pages: '1-3' },
    );
    const limit = HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
      executionStatus: 'success',
      settled: {
        executionStatus: 'success',
        responseParts: [{ text: 'x'.repeat(limit + 1024) }],
      },
    });
    // The Broker the stop returns is rebuilt from the journal and has only
    // answered status/cancel, so its capability is unresolved until the
    // settle asks the Runtime for it. The fixture answers that one route with
    // a real capability document instead of mocking `capabilityDigest`, so
    // the guidance below is chosen by the digest the Runtime reported.
    const capabilities = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              protocolVersion: 1,
              harnessSessionId: SESSION_ID,
              scope: {
                tenantId: 'tenant',
                workspaceId: 'workspace',
                workspaceGeneration: '1',
                capabilityDigest: RESIDENT_WORKSPACE_CAPABILITY_DIGEST,
                isolationClass: 'workspace',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
        ),
      );
    const replacement = await open('boot-2', false);
    try {
      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...stopped.settledResults.keys()]).toEqual([EXECUTION_ID]);
      expect(
        await settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          unobserved: stopped.unobserved,
          settledResults: stopped.settledResults,
          broker: stopped.broker,
        }),
      ).toBe('settled');
      expect(capabilities).toHaveBeenCalledOnce();
      expect(String(capabilities.mock.calls[0]?.[0])).toContain(
        '/runtimes:capabilities',
      );
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('success');
      expect(response?.['outputOmitted']).toBe(true);
      // The resident digest changes the guidance: a resident Workspace has no
      // PDF page range to name, unlike the non-resident default.
      expect(String(response?.['error'])).toContain('offset/limit range');
      expect(String(response?.['error'])).not.toContain('pages range for PDFs');
      const settled = await replacement.authority.harnessRunAuthorization();
      expect(settled.status).toBe('runnable');
      if (settled.status === 'runnable')
        expect(settled.checkpoint.continuation.phase).not.toBe('await_runtime');
    } finally {
      await replacement.close();
    }
  });

  it('settles a settled read_file even when the guidance lookup rejects (R4-1)', async () => {
    await parkAtAwaitRuntime(
      'read_file',
      false,
      false,
      true,
      undefined,
      PROMPT_ID,
      { file_path: '0.pdf', pages: '1-3' },
    );
    const limit = HTTP_MANAGED_SESSION_STORE_CONTRACT.maxInlineResourceBytes;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
      executionStatus: 'success',
      settled: {
        executionStatus: 'success',
        responseParts: [{ text: 'x'.repeat(limit + 1024) }],
      },
    });
    // A settled record outlives the Runtime that produced it: its status read
    // is answered from the durable ledger, while `/runtimes:capabilities` goes
    // through the Workspace resolver and refuses when the mount is gone. The
    // range guidance is cosmetic, so that refusal must not abort the settle —
    // and the fallback must not read the still-unresolved capability getter.
    const capabilities = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Workspace execution was refused.'));
    const replacement = await open('boot-2', false);
    try {
      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...stopped.settledResults.keys()]).toEqual([EXECUTION_ID]);
      expect(
        await settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          unobserved: stopped.unobserved,
          settledResults: stopped.settledResults,
          broker: stopped.broker,
        }),
      ).toBe('settled');
      expect(capabilities).toHaveBeenCalledOnce();
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('success');
      expect(response?.['outputOmitted']).toBe(true);
      // The fallback wording is the non-resident one.
      expect(String(response?.['error'])).toContain('offset/limit range');
      expect(String(response?.['error'])).toContain('pages range for PDFs');
      const settled = await replacement.authority.harnessRunAuthorization();
      expect(settled.status).toBe('runnable');
      if (settled.status === 'runnable')
        expect(settled.checkpoint.continuation.phase).not.toBe('await_runtime');
    } finally {
      await replacement.close();
    }
  });

  it('breaks the terminal poll when an execution is fenced abandoned after the cancel', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue({ state: 'abandoned' });
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      // Loss evidence arriving late must still end the stop: a poll that
      // does not break here spins the full 30 s deadline and throws.
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      // The stop was accepted on the terminal fence alone, so the execution
      // lands in the unobserved set — and the settle journals an honest
      // unknown for it rather than a cancelled nobody witnessed.
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('counts an execution that vanishes mid-cancel as unobserved', async () => {
    await parkAtAwaitRuntime();
    // The pre-cancel read proves the Broker knew the execution; the record
    // then vanishes (a reclaimed owner answers a definitive not-found, not
    // a terminal fence) before the first post-cancel poll.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue(undefined);
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const { unobserved } = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(cancel).toHaveBeenCalledTimes(1);
      // A record the Broker knew one read earlier and then lost is not a
      // witnessed stop: it joins the fenced executions in the unobserved
      // set instead of being certified as a cancellation.
      expect([...unobserved]).toEqual([EXECUTION_ID]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      expect(String(response?.['error'])).not.toContain(
        'cancelled with its owner',
      );
    } finally {
      await replacement.close();
    }
  });

  it('publishes the journaled unobserved outcome on a compensating retry', async () => {
    await parkAtAwaitRuntime();
    // Attempt 1 reads the execution pre-cancel, then its record vanishes
    // before the first post-cancel poll: the stop counts it unobserved.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const first = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...first.unobserved]).toEqual([EXECUTION_ID]);
      const published: Buffer[] = [];
      const publishOriginal =
        LocalManagedSessionResourceStore.prototype.publish;
      vi.spyOn(
        LocalManagedSessionResourceStore.prototype,
        'publish',
      ).mockImplementation(async function (
        this: LocalManagedSessionResourceStore,
        type,
        bytes,
      ) {
        if (type === 'managed-tool-outcome') published.push(bytes);
        return publishOriginal.call(this, type, bytes);
      });
      // Fail the first settle after its journal write: the tool_result is
      // durable while the checkpoint item stays in_progress.
      let failCommit = true;
      const commitOriginal = (
        LocalManagedSessionAuthority.prototype as unknown as {
          commitCheckpoint: (
            this: LocalManagedSessionAuthority,
            ...args: unknown[]
          ) => Promise<unknown>;
        }
      ).commitCheckpoint;
      vi.spyOn(
        LocalManagedSessionAuthority.prototype,
        'commitCheckpoint' as never,
      ).mockImplementation(async function (
        this: LocalManagedSessionAuthority,
        ...args: unknown[]
      ) {
        if (failCommit) {
          failCommit = false;
          throw new Error('checkpoint commit rejected');
        }
        return commitOriginal.apply(this, args);
      });
      await expect(
        settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          unobserved: first.unobserved,
        }),
      ).rejects.toThrow('checkpoint commit rejected');
      // Attempt 2: the reclaimed record reads as already-stopped to the
      // fresh stop, so the retry carries an empty unobserved set — but the
      // outcome it publishes must stay the honest one the journal already
      // carries, not a witnessed cancellation recomputed from this
      // attempt's reads.
      const second = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect(second.unobserved.size).toBe(0);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: second.unobserved,
      });
      const outcomes = published.map(
        (bytes) =>
          JSON.parse(bytes.toString()) as {
            functionResponse?: { response?: Record<string, unknown> };
          },
      );
      expect(outcomes).toHaveLength(2);
      for (const outcome of outcomes)
        expect(outcome.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
      // The dedup still holds: one durable tool_result total.
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose post-cancel poll reads unknown into the retry', async () => {
    // R8-1: the throw exits of the stop loop are terminal exits too — the
    // id must land in the caller's carry before the throw, or the retry
    // reads the reclaimed record as already-stopped and certifies a
    // cancellation nobody witnessed.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValueOnce({ state: 'unknown' })
      // Attempt 2: the Broker reclaimed the record.
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: carried,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('requests every parked stop before polling and carries only the execution that times out (R1-5)', async () => {
    const sibling = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await parkAtAwaitRuntime('write_file', false, false, true, sibling);
    let currentTime = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => currentTime);
    const cancellations: string[] = [];
    let polls = 0;
    let siblingPolls = 0;
    let releaseSlowRead!: () => void;
    const slowRead = new Promise<void>((resolve) => {
      releaseSlowRead = resolve;
    });
    let recordReclaimed = false;
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (id) => {
        if (id === sibling && cancellations.includes(sibling)) {
          siblingPolls++;
          // R1-5: the sibling settles with a real payload before the
          // deadline. The retry's carried result must journal that outcome,
          // never a synthetic cancellation, or the settled-vs-cancelled
          // distinction this PR exists for stays unpinned.
          return siblingPolls === 1
            ? { state: 'executing' }
            : {
                state: 'settled',
                settled: {
                  executionStatus: 'success',
                  responseParts: [{ text: 'wrote b.txt' }],
                },
              };
        }
        if (recordReclaimed) return undefined;
        if (id === EXECUTION_ID && cancellations.includes(id)) {
          expect(cancellations).toEqual([EXECUTION_ID, sibling]);
          await slowRead;
          currentTime += 15_000;
          polls++;
        }
        return { state: 'executing' };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockImplementation(
      async (id) => {
        cancellations.push(id);
      },
    );
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      const stopped = (async () => {
        await expect(
          stopParkedRuntimeExecutions({
            session: replacement,
            promptId: PROMPT_ID,
            brokerOptions,
            carryUnobservedInto: carried,
          }),
        ).rejects.toThrow(
          'Runtime execution did not reach a terminal state after cancellation.',
        );
      })();
      try {
        await vi.waitFor(() => expect(siblingPolls).toBe(2));
      } finally {
        releaseSlowRead();
        await stopped;
      }
      expect([...carried]).toEqual([EXECUTION_ID]);
      expect(polls).toBe(2);
      recordReclaimed = true;
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        ...retry,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
      const siblingResponse = journaled[1]?.message?.parts?.[0]
        ?.functionResponse?.response as Record<string, unknown> | undefined;
      expect(siblingResponse?.['executionStatus']).toBe('success');
      expect(String(siblingResponse?.['output'])).toContain('wrote b.txt');
      expect(siblingResponse?.['error']).toBeUndefined();
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose post-cancel status read rejects into the retry', async () => {
    // R9-1: a status() rejection is an exit the loop's own add sites never
    // reach — the id must land in the caller's carry from the read's
    // catch, or the retry reads the reclaimed record as already-stopped
    // and certifies a cancellation nobody witnessed.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockRejectedValue(new Error('transient broker error'));
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID]);
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose pre-cancel status read rejects into the retry', async () => {
    // R9-1's symmetric exit: the read faults before the cancel is even
    // issued, and the carry is the only place the unproven stop survives
    // the throw.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockRejectedValue(
      new Error('transient broker error'),
    );
    const cancel = vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel');
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID]);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('carries an execution whose pre-cancel read answers unknown into the retry', async () => {
    // The id must land in the caller's carry before the throw, or the retry
    // reads the reclaimed record as already-stopped and certifies a
    // cancellation nobody witnessed.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValueOnce({ state: 'unknown' })
      // Attempt 2: the Broker reclaimed the record.
      .mockResolvedValue(undefined);
    const cancel = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'cancel')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      expect(cancel).toHaveBeenCalledExactlyOnceWith(EXECUTION_ID);
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect(retry.unobserved).toBe(carried);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        unobserved: carried,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('prunes a carried execution a later attempt positively witnesses settled', async () => {
    // R10-3: the carry is add-only at every other exit, so a transient
    // fault's id must leave the carry when a later attempt positively
    // witnesses the stop — otherwise the settle journals a Broker fence
    // that never happened. Two parked executions pin both prune sites:
    // EXECUTION_ID at the pre-cancel read, EXECUTION_2 at the post-cancel
    // poll.
    const EXECUTION_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    await parkAtAwaitRuntime('write_file', false, false, true, EXECUTION_2);
    const statuses: Record<
      string,
      Array<{ state: HostedBrokerExecutionState } | Error>
    > = {
      [EXECUTION_ID]: [
        // Attempt 1: the transient fault that counts the id.
        new Error('transient broker error'),
        // Attempt 2: the positive pre-cancel witness.
        { state: 'settled' },
      ],
      [EXECUTION_2]: [
        // Attempt 1 still cancels the sibling and records its read fault.
        { state: 'executing' },
        new Error('transient broker error'),
        // Attempt 2: executing, then the positive post-cancel witness.
        { state: 'executing' },
        { state: 'settled' },
      ],
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockImplementation(
      async (executionCallId) => {
        const next = statuses[executionCallId]?.shift();
        if (next === undefined)
          throw new Error(`unexpected status read for ${executionCallId}`);
        if (next instanceof Error) throw next;
        if (next.state !== 'settled') return next;
        return {
          state: 'settled',
          settled:
            executionCallId === EXECUTION_ID
              ? {
                  executionStatus: 'success',
                  responseParts: [{ text: 'file written before cancellation' }],
                }
              : {
                  executionStatus: 'not_started',
                  responseParts: [],
                  error: { message: 'Stopped before dispatch' },
                },
        };
      },
    );
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        stopParkedRuntimeExecutions({
          session: replacement,
          promptId: PROMPT_ID,
          brokerOptions,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('transient broker error');
      expect([...carried]).toEqual([EXECUTION_ID, EXECUTION_2]);
      // Both a pre-cancel and a post-cancel witness clear the carry.
      const retry = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
        carryUnobservedInto: carried,
      });
      expect([...carried]).toEqual([]);
      await settleParkedTurnCancelled({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        ...retry,
      });
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(2);
      expect(
        journaled.map((entry) => entry.message?.parts?.[0]?.functionResponse),
      ).toMatchObject([
        {
          id: 'call-1',
          response: {
            executionStatus: 'success',
            output: 'file written before cancellation',
          },
        },
        {
          id: 'call-2',
          response: {
            executionStatus: 'not_started',
            error: 'Stopped before dispatch',
          },
        },
      ]);
    } finally {
      await replacement.close();
    }
  });

  it('threads the caller-owned unobserved carry through an interrupted-turn settle retry', async () => {
    // The wake funnel retries this helper on the busy cadence, so the
    // R8-1 contract holds one level up: a stop that throws post-cancel
    // hands the counted id to the caller's carry, and the retry that
    // reads the reclaimed record journals the honest unknown.
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockResolvedValueOnce({ state: 'executing' })
      .mockResolvedValueOnce({ state: 'unknown' })
      .mockResolvedValue(undefined);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'cancel').mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const carried = new Set<string>();
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          toolProfile: true,
          carryUnobservedInto: carried,
        }),
      ).rejects.toThrow('Runtime execution outcome is unknown.');
      expect([...carried]).toEqual([EXECUTION_ID]);
      const runtime = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        toolProfile: true,
        carryUnobservedInto: carried,
      });
      expect(runtime.kind).toBe('ready');
      const journaled = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(journaled).toHaveLength(1);
      const response = journaled[0]?.message?.parts?.[0]?.functionResponse
        ?.response as Record<string, unknown> | undefined;
      expect(response?.['executionStatus']).toBe('unknown');
      expect(String(response?.['error'])).toContain('could not be observed');
    } finally {
      await replacement.close();
    }
  });

  it('does not journal a tool result twice across a recovery retry', async () => {
    await parkAtAwaitRuntime('write_file', true);
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'execute').mockResolvedValue({
      executionStatus: 'success',
      responseParts: [{ text: 'done' }],
    } as never);
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      );
      expect(recovered).toBeDefined();
      // The retry skipped only the duplicate write: the resolve still ran, so
      // the checkpoint reached results_ready and the report says so.
      expect(recovered!.report.phase).toBe('results_ready');
      expect(recovered!.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'settled' },
        }),
      ]);
      const results = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(results).toHaveLength(1);
    } finally {
      await replacement.close();
    }
  });

  it('resolves a cancelled park with its previously journaled successful result', async () => {
    await parkAtAwaitRuntime('write_file', true);
    const replacement = await open('boot-2', false);
    try {
      expect(
        await settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
        }),
      ).toBe('settled');
      const results = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(results.map((entry) => entry.uuid)).toEqual(['result-1']);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('Expected runnable checkpoint');
      expect(authorization.checkpoint.continuation.phase).toBe('results_ready');
      const outcomeRef = authorization.checkpoint.tools?.items[0]?.outcomeRef;
      if (!outcomeRef) throw new Error('Expected a settled outcome');
      const bytes = await replacement.resources.read(outcomeRef);
      const outcome: unknown = JSON.parse(bytes.toString('utf8'));
      expect(outcome).toMatchObject({
        executionCallId: EXECUTION_ID,
        functionResponse: {
          id: 'call-1',
          response: { executionStatus: 'success' },
        },
      });
    } finally {
      await replacement.close();
    }
  });

  it('keeps a durable journaled result over a conflicting settled result (R1-4)', async () => {
    await parkAtAwaitRuntime('write_file', true);
    // The retry's stop observes a settled payload that contradicts the
    // already journaled outcome. The durable record (and the outcome the
    // checkpoint resolves to) must win, or a retry would overwrite what the
    // previous attempt proved.
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'settled',
      settled: {
        executionStatus: 'error',
        responseParts: [{ text: 'settled payload must not overwrite' }],
        error: { message: 'settled after the journal' },
      },
    });
    const replacement = await open('boot-2', false);
    try {
      const stopped = await stopParkedRuntimeExecutions({
        session: replacement,
        promptId: PROMPT_ID,
        brokerOptions,
      });
      expect([...stopped.settledResults.keys()]).toEqual([EXECUTION_ID]);
      expect(
        await settleParkedTurnCancelled({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          ...stopped,
        }),
      ).toBe('settled');
      const results = (await replacement.sink.project()).filter(
        (entry) =>
          entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
      );
      expect(results.map((entry) => entry.uuid)).toEqual(['result-1']);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      if (authorization.status !== 'runnable')
        throw new Error('Expected runnable checkpoint');
      const outcomeRef = authorization.checkpoint.tools?.items[0]?.outcomeRef;
      if (!outcomeRef) throw new Error('Expected a settled outcome');
      const outcome: unknown = JSON.parse(
        (await replacement.resources.read(outcomeRef)).toString('utf8'),
      );
      expect(outcome).toMatchObject({
        functionResponse: {
          id: 'call-1',
          response: { executionStatus: 'success' },
        },
      });
      const serialized = JSON.stringify(outcome);
      expect(serialized).not.toContain('settled payload must not overwrite');
      expect(serialized).not.toContain('settled after the journal');
    } finally {
      await replacement.close();
    }
  });

  it.each([false, true])(
    'keeps a shared Runtime owner during recovery (passive=%s)',
    async (passive) => {
      await parkAtAwaitRuntime(
        'write_file',
        false,
        false,
        true,
        undefined,
        'hooks-old-owner',
      );
      const acquire = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
        });
      const status = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'status')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
          return { state: 'executing' };
        });
      const execute = vi
        .spyOn(HostedWorkspaceBroker.prototype, 'execute')
        .mockImplementation(async function (this: HostedWorkspaceBroker) {
          expect(this.runtimeSessionId).toBe('hooks-old-owner');
          return {
            executionStatus: 'success',
            responseParts: [{ text: 'done' }],
          } as never;
        });
      const replacement = await open('boot-2', false);
      try {
        const recovered = mustRecover(
          await recoverHostedRuntimeTurn({
            session: replacement,
            sessionId: SESSION_ID,
            cwd: root,
            promptId: PROMPT_ID,
            brokerOptions,
            passive,
          }),
        );
        expect(recovered).toMatchObject({
          acquiredRuntime: true,
          runtimeSessionId: 'hooks-old-owner',
        });
        expect(recovered?.report.executions[0]?.runtimeSessionId).toBe(
          'hooks-old-owner',
        );
        // Both modes adopt the original owner now: the continuation to
        // re-dispatch into it, the cancellation to read and release it.
        expect(acquire).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(passive ? 0 : 1);
        expect(status).toHaveBeenCalledTimes(passive ? 1 : 0);
      } finally {
        await replacement.close();
      }
    },
  );

  it('reports only the state, never the result payload, from a passive read', async () => {
    await parkAtAwaitRuntime();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'acquire').mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const settled = {
      state: 'settled' as const,
      executionStatus: 'success',
      settled: {
        executionStatus: 'success' as const,
        responseParts: [{ text: 'private tool output' }],
      },
    };
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue(
      settled,
    );
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(HostedWorkspaceBroker.prototype.acquire).toHaveBeenCalled();
      // The adoption is held for the cancel route: loading never releases it.
      expect(release).not.toHaveBeenCalled();
      // A passive load only reads: nothing may be journaled for the prompt.
      expect(
        (await replacement.sink.project()).filter(
          (entry) =>
            entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
        ),
      ).toHaveLength(0);
      expect(recovered!.report.executions[0]).toEqual({
        functionCallId: 'call-1',
        toolName: 'write_file',
        executionCallId: EXECUTION_ID,
        runtimeSessionId: PROMPT_ID,
        outcome: 'known',
        status: { state: 'settled' },
      });
    } finally {
      await replacement.close();
    }
  });

  it('adopts the Runtime Session on a passive results_ready load', async () => {
    // The parked turn's executions all settled before the owner died: zero
    // pending, yet the dead owner's Runtime Session still pins the Workspace.
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledOnce();
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(recovered.report.phase).toBe('results_ready');
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('leaves the adoption owed when a passive load fails transiently', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status')
      .mockRejectedValueOnce(new Error('transient broker error'))
      .mockResolvedValue({ state: 'prepared' });
    const first = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('transient broker error');
      // No compensation release: a release persists RELEASED and wedges
      // every retried acquire with 409 runtime_session_not_acquirable on the
      // real Broker.
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    // The retried takeover re-acquires the same identity — idempotent
    // server-side — and produces the report.
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(recovered.report.executions).toEqual([
        expect.objectContaining({
          executionCallId: EXECUTION_ID,
          outcome: 'known',
          status: { state: 'prepared' },
        }),
      ]);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  it('propagates an acquire failure without a compensation release', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockRejectedValue(new Error('broker unreachable'));
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('broker unreachable');
      expect(acquire).toHaveBeenCalledOnce();
      // A lost acquire reply may still have landed READY server-side;
      // releasing here would wedge the retried takeover. Leave it owed.
      expect(release).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('leaves the adoption owed when the final authorization fails on a passive load', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const first = await open('boot-2', false);
    try {
      const authority = first.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.reject(new Error('store hiccup'));
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('store hiccup');
      expect(acquire).toHaveBeenCalledOnce();
      // The load route offers the coordinator a retry, so a release here
      // would persist RELEASED and wedge every retried acquire with
      // runtime_session_not_acquirable.
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    // The retried takeover re-acquires the same identity — idempotent
    // server-side — and produces the report.
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  it('leaves the adoption owed when the final authorization is not runnable on a passive load', async () => {
    await parkAtAwaitRuntime();
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    vi.spyOn(HostedWorkspaceBroker.prototype, 'status').mockResolvedValue({
      state: 'prepared',
    });
    const first = await open('boot-2', false);
    try {
      const authority = first.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          // A transiently blocked authorization (the erased store read,
          // carrying the authority's message) is not a reason to release:
          // the coordinator retries the load, and a release would wedge it.
          return Promise.resolve({
            status: 'blocked',
            reason: 'missing_state',
            message: 'the HTTP Managed Session writer is not active.',
          } as never);
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: first,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      ).rejects.toThrow('the HTTP Managed Session writer is not active.');
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).not.toHaveBeenCalled();
    } finally {
      await first.close();
    }
    const second = await open('boot-3', false);
    try {
      const recovered = mustRecover(
        await recoverHostedRuntimeTurn({
          session: second,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: true,
        }),
      );
      expect(acquire).toHaveBeenCalledTimes(2);
      expect(recovered).toBeDefined();
      expect(recovered.acquiredRuntime).toBe(true);
      expect(release).not.toHaveBeenCalled();
    } finally {
      await second.close();
    }
  });

  it('hands the lease back when a continuation loses its re-attach acquire reply', async () => {
    await parkAtAwaitRuntime('write_file', false, true);
    const lostReply = new Error('lost acquire reply');
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockRejectedValue(lostReply);
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const execute = vi.spyOn(HostedWorkspaceBroker.prototype, 'execute');
    const replacement = await open('boot-2', false);
    try {
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toBe(lostReply);
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
    } finally {
      await replacement.close();
    }
  });

  it('hands the lease back when the final authorization fails on a continuation load', async () => {
    // The no-pending re-attach shape: the continuation acquires even with
    // nothing left to drive, and this route's failure exits are the only
    // handback that exists when no report is returned.
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.reject(new Error('store hiccup'));
        return original();
      });
      await expect(
        recoverHostedRuntimeTurn({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions,
          passive: false,
        }),
      ).rejects.toThrow('store hiccup');
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await replacement.close();
    }
  });

  it('hands the lease back when the final authorization is not runnable on a continuation load', async () => {
    await parkAtAwaitRuntime('write_file', false, true);
    const acquire = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'acquire')
      .mockResolvedValue();
    const release = vi
      .spyOn(HostedWorkspaceBroker.prototype, 'release')
      .mockResolvedValue();
    const replacement = await open('boot-2', false);
    try {
      const authority = replacement.authority;
      const original = authority.harnessRunAuthorization.bind(authority);
      let authorizationCalls = 0;
      vi.spyOn(authority, 'harnessRunAuthorization').mockImplementation(() => {
        authorizationCalls += 1;
        if (authorizationCalls === 2)
          return Promise.resolve({
            status: 'blocked',
            reason: 'missing_state',
          } as never);
        return original();
      });
      // A bare missing_state is the durable absence: the lease is handed
      // back BEFORE the classification, so the decline is the answer.
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions,
        passive: false,
      });
      expect(outcome).toEqual({
        kind: 'declined',
        reason: 'checkpoint_blocked',
      });
      expect(acquire).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      await replacement.close();
    }
  });
});
