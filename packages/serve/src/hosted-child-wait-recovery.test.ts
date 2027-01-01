/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * #13708: the foreground child wait must be restart-recoverable. A parent
 * that admitted a foreground child and then lost its process wedged every
 * later Turn before this suite's mechanism — recovery could only decline
 * the parked Turn (model_start), the child Session stayed ACTIVE with its
 * result never consumed, and close/delete could never pay the cascade debt
 * because the parent never became attachable again.
 *
 * The suite pins the mechanism's own code: a live authority parks at the
 * durable wait, a replacement authority over the same store classifies
 * through recoverHostedRuntimeTurn, and the settle/fill/resume helpers
 * shared by every settle path fold what the checkpoint still owes. The
 * routes themselves are driven end-to-end — including one wedge minted
 * by the production admission — in hosted-harness-session.takeover-child-waits.test.ts
 * (R1-8); the wedge here is minted by direct harness commits, which the
 * route cases prove reaches the same stored shape.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalJsonlManagedSessionJournalStore } from '@qwen-code/qwen-code-core/managed-runtime/local-jsonl-managed-session-journal-store.js';
import { LocalManagedSessionResourceStore } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-resources.js';
import {
  openManagedSession,
  type ManagedSession,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import { createManagedHarnessHandle } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-factory.js';
import { resetManagedRuntimeDispatchGatesForTest } from '@qwen-code/qwen-code-core/managed-runtime/managed-runtime-dispatch-gate.js';
import type { HarnessAgentWaitRun } from '@qwen-code/qwen-code-core/managed-runtime/managed-harness-checkpoint.js';
import {
  answerCommittedTurnCalls,
  answerResumedTurnCalls,
  fillParkedRoundAgentGaps,
  fillParkedRoundCommandGaps,
  recoverHostedRuntimeTurn,
  settleCancelledAgentWaitRuns,
  settleInterruptedTurnRuntime,
} from './hosted-runtime-recovery.js';
import { HostedSessionCommandSession } from './hosted-session-command-session.js';
import { parkNeedsNoRuntimeSettlement } from './hosted-harness-session.js';
import { HostedChildAgentSession } from './hosted-child-agent-session.js';
import { HOSTED_AGENT_CALL_NOT_REACHED_TEXT } from './hosted-child-call-answers.js';
import { HostedTeamSession } from './hosted-team-session.js';
import { HostedSessionMessageSession } from './hosted-session-message-session.js';
import { sessionMessageId } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-message-operations.js';
import {
  HostedToolRecoveryRequiredError,
  HostedWorkspaceToolTurn,
} from './hosted-workspace-tool-turn.js';
// The Broker is mocked below purely so the ToolTurn's constructor warm-up
// never dials out; the agent path never dispatches through it.
import './hosted-workspace-broker.js';

const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const PROMPT_ID = '33333333-3333-4333-8333-333333333333';
// The production derivation (hostedChildRunIdFor), never the mock
// Broker's hardcoded runtimeSessionId ('prompt') — an id no production
// launch would mint is off the surface the fill derives from (R1-8).
const CHILD_RUN_ID = `${PROMPT_ID}:call-1`;
const DIGEST = 'a'.repeat(64);

const broker = vi.hoisted(() => ({
  warm: vi.fn().mockResolvedValue(undefined),
  acquire: vi.fn().mockResolvedValue(undefined),
  prepare: vi.fn(),
  prepareV3: vi.fn(),
  execute: vi.fn(),
  executeV3: vi.fn(),
  acknowledgeV3: vi.fn(),
  cancel: vi.fn().mockResolvedValue(undefined),
  release: vi.fn().mockResolvedValue(undefined),
  acknowledge: vi.fn().mockResolvedValue(undefined),
  registerPublisher: vi.fn().mockResolvedValue('1'),
  fileHistory: vi.fn(),
}));
vi.mock('./hosted-workspace-broker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hosted-workspace-broker.js')>()),
  HostedWorkspaceBroker: class {
    resolveCapabilities = async () => {};
    readonly runtimeSessionId = 'prompt';
    warm = broker.warm;
    acquire = broker.acquire;
    prepare = broker.prepare;
    prepareV3 = broker.prepareV3;
    execute = broker.execute;
    executeV3 = broker.executeV3;
    acknowledgeV3 = broker.acknowledgeV3;
    cancel = broker.cancel;
    release = broker.release;
    acknowledge = broker.acknowledge;
    registerPublisher = broker.registerPublisher;
    fileHistory = broker.fileHistory;
  },
}));

describe('hosted child wait recovery (#13708)', () => {
  let root: string;
  const sessionKey = {
    tenantId: 'tenant',
    workspaceId: 'workspace',
    sessionId: SESSION_ID,
  };

  beforeEach(async () => {
    resetManagedRuntimeDispatchGatesForTest();
    vi.clearAllMocks();
    broker.warm.mockResolvedValue(undefined);
    broker.acquire.mockResolvedValue(undefined);
    broker.cancel.mockResolvedValue(undefined);
    broker.release.mockResolvedValue(undefined);
    broker.acknowledge.mockResolvedValue(undefined);
    broker.registerPublisher.mockResolvedValue('1');
    root = await mkdtemp(path.join(tmpdir(), 'hosted-child-wait-recovery-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  async function open(workerId: string, create: boolean) {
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
                toolProfile: 'hosted-workspace-files/1',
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

  function childrenOf(session: ManagedSession): HostedChildAgentSession {
    return new HostedChildAgentSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
    );
  }

  function toolResultEntries(
    projected: Awaited<ReturnType<ManagedSession['sink']['project']>>,
  ) {
    return projected.filter(
      (entry) =>
        entry.daemonPromptId === PROMPT_ID && entry.type === 'tool_result',
    );
  }

  /** A replacement-process ToolTurn: resume arm, real commit channel.
   * The caller keeps `consumption` so the resume arm's replay-safe mark
   * is asserted, never collected silently (R1-11). */
  function resumeTurn(
    session: ManagedSession,
    consumption: string[],
  ): HostedWorkspaceToolTurn {
    return new HostedWorkspaceToolTurn(
      { baseUrl: 'http://127.0.0.1:1', token: 'test' },
      session,
      createManagedHarnessHandle(session),
      PROMPT_ID,
      async (type, messageParts, model, identity) => {
        const uuid = identity?.uuid ?? randomUUID();
        await session.sink.write({
          uuid,
          parentUuid: null,
          sessionId: SESSION_ID,
          timestamp: identity?.timestamp ?? new Date().toISOString(),
          model,
          type,
          cwd: root,
          version: 'test',
          daemonPromptId: PROMPT_ID,
          message: {
            role: type === 'assistant' ? 'model' : 'user',
            parts: messageParts,
          },
        });
        return uuid;
      },
      () => true,
      undefined,
      {
        resources: session.resources,
        assertWritable: async () => undefined,
      },
      undefined,
      {
        profile: 'hosted-workspace-shell/1',
        childAgents: {
          funnel: childrenOf(session),
          depth: 0,
          queueConsumption: (childRunId) => consumption.push(childRunId),
        },
      },
    );
  }

  const waitRun: HarnessAgentWaitRun = {
    childRunId: CHILD_RUN_ID,
    functionCallId: 'call-1',
    toolName: 'agent',
    // The commit-returned uuid of the assistant message that carries the
    // wait's call — production passes it as `modelMessageId`, so the round
    // selector keys on it.
    modelMessageId: 'assistant-1',
    consumed: false,
  };

  /** Parks a live session at the durable wait, then closes it (the wedge). */
  async function parkWedged(
    withAssistantRound = false,
    orphanName = 'agent',
  ): Promise<void> {
    const session = await open('boot-1', true);
    try {
      await park(session, withAssistantRound, orphanName);
    } finally {
      await session.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
  }

  /** The wedge's durable record on an already-open owner: input, runnable,
   * one admitted child, the durable wait, and (optionally) the round the
   * dead loop journaled. The RUNNING child must keep its ledger so the
   * comeback can drive it — no terminal event here. */
  async function park(
    session: ManagedSession,
    withAssistantRound: boolean,
    orphanName = 'agent',
    orphanArgs: Record<string, unknown> = {},
  ): Promise<void> {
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
        sessionKey,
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
    const launched = await childrenOf(session).admit({
      childRunId: CHILD_RUN_ID,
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
      executionCallId: CHILD_RUN_ID,
    });
    await harness.commitAwaitAgent(
      [waitRun],
      { turnId: PROMPT_ID, promptId: PROMPT_ID },
      { attemptId: 'attempt-1', routeRef: launched.inputRef },
    );
    if (withAssistantRound) {
      // The wedged batch's own round: the dead loop reached call-1's wait
      // but never the sibling call-2 — the durable journal records the
      // assistant message the resume story must account for.
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            {
              functionCall: {
                id: 'call-2',
                name: orphanName,
                args: orphanArgs,
              },
            },
          ],
        },
      });
    }
  }

  /** The relay lands the child's terminal result and its acceptance. */
  async function settleTheChild(session: ManagedSession): Promise<void> {
    const children = childrenOf(session);
    await children.dispatchStarted(CHILD_RUN_ID, {
      dispatchId: 'dispatch-1',
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(CHILD_RUN_ID, 'child-session-1');
    await children.settleCompleted(CHILD_RUN_ID, {
      result: Buffer.from('{"review":"the diff is clean"}', 'utf8'),
      receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
    });
    await children.accept(CHILD_RUN_ID, {});
  }

  it('interruption point 1: re-enters the wait and folds the settled answer exactly once', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        passive: false,
      });
      expect(outcome.kind).toBe('recovered');
      if (outcome.kind !== 'recovered') return;
      expect(outcome.turn.report.phase).toBe('await_agent');

      // The relay keeps working against the attached daemon: the child
      // settles, then the resume arm folds its answer into the tool call.
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );

      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'the diff is clean',
      );
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'model_output_committed',
        );
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      const children = childrenOf(replacement);
      expect(children.acceptance(CHILD_RUN_ID)).toBeDefined();
      // The replay-safe marks ran outside the fold's journaled gate:
      // the relay's accepted delivery and the parent's consumption
      // queue both advanced (R1-11).
      expect(children.record(CHILD_RUN_ID)?.run.delivery?.state).toBe(
        'accepted',
      );
      expect(consumption).toEqual([CHILD_RUN_ID]);
    } finally {
      await replacement.close();
    }
  });

  it('interruption point 2: the committed answer folds exactly once past a lost reply', async () => {
    await parkWedged();
    // The owner committed the answer, then died before the resolve — the
    // replacement must not re-commit what the journal already carries.
    const first = await open('boot-1b', false);
    try {
      await settleTheChild(first);
      await first.sink.write({
        uuid: 'fold-1',
        parentUuid: 'assistant-1',
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'tool_result',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'agent',
                response: { executionStatus: 'success' },
              },
            },
          ],
        },
      });
    } finally {
      await first.close();
    }

    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );
      const projected = await replacement.sink.project();
      expect(toolResultEntries(projected)).toHaveLength(1);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // The acceptance advanced even though the commit was skipped: the
      // wait leaves its marker either way.
      expect(childrenOf(replacement).acceptance(CHILD_RUN_ID)).toBeDefined();
    } finally {
      await replacement.close();
    }
  });

  it('a cancellation takeover abandons the wait while the child keeps its ledger', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      const abort = new AbortController();
      abort.abort();
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        abort.signal,
      );
      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // The abandoned child is not revoked: its run record stands for the
      // relay to keep driving. The abandoned fold pays no accepted
      // delivery — there is none — so the resume arm leaves the
      // consumption queue untouched here.
      const record = childrenOf(replacement).record(CHILD_RUN_ID);
      expect(record).toBeDefined();
      expect(record?.run.state).not.toBe('cancelled');
      expect(consumption).toEqual([]);
    } finally {
      await replacement.close();
    }
  });

  it('the cancel settlement abandons and resolves the wait, replayed silently', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      await settleCancelledAgentWaitRuns({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        runs: [waitRun],
      });
      // Replayed cancel: the journaled set already carries the fold.
      await settleCancelledAgentWaitRuns({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        runs: [waitRun],
      });
      const results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(1);
      expect(JSON.stringify(results[0]?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      expect(results[0]?.parentUuid).toBe('assistant-1');
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
    } finally {
      await replacement.close();
    }
  });

  it('a second death past the last fold leaves only the orphan sibling, and the fill answers it', async () => {
    await parkWedged(true);
    // First comeback: the admitted wait folds and the checkpoint lands the
    // carried all-consumed shape — then this owner dies too.
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The carried group classifies as the wait, every run settled — no
      // outstanding run remains, and the route arms pair the orphan call-2.
      const outcome = await recoverHostedRuntimeTurn({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: { baseUrl: 'http://127.0.0.1:1', token: 'test' },
        passive: false,
      });
      expect(outcome.kind).toBe('recovered');
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      const results = toolResultEntries(await replacement.sink.project());
      const ids = results
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id)
        .sort();
      expect(ids).toEqual(['call-1', 'call-2']);
    } finally {
      await replacement.close();
    }
  });

  /** The admitted orphan's chain completes against the attached daemon. */
  async function settleOrphan(
    session: ManagedSession,
    runId: string,
    text: string,
  ): Promise<HostedChildAgentSession> {
    const children = childrenOf(session);
    await children.dispatchStarted(runId, {
      dispatchId: `dispatch-${runId.split(':').at(-1)}`,
      runtime: { runtimeBindingId: 'binding-2', generation: '1' },
    });
    await children.attach(runId, 'child-session-2');
    await children.settleCompleted(runId, {
      result: Buffer.from(`{"review":"${text}"}`, 'utf8'),
      receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
    });
    await children.accept(runId);
    return children;
  }

  it('an admitted orphan polling mid-flight folds its late settlement truthfully', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
      // Mid-flight only: a dispatch, no settlement yet — the fill's own
      // poll must wait, and the late answer must be the truthful one.
      await childrenOf(first).dispatchStarted(orphanRunId, {
        dispatchId: 'dispatch-call-2',
        runtime: { runtimeBindingId: 'binding-2', generation: '1' },
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The poll's wait is the behavior this case is named for: the
      // ledger read must fire more than once, never a single read that
      // gives up (R1-36).
      const ledgerReads = vi.spyOn(
        HostedChildAgentSession.prototype,
        'acceptedRun',
      );
      const driving = (async () => {
        await new Promise((resolve) => setTimeout(resolve, 600));
        await settleOrphan(replacement, orphanRunId, 'two late diffs clean');
      })();
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      await driving;
      expect(filled).toBe(1);
      const orphanReads = ledgerReads.mock.calls.filter(
        ([runId]) => runId === orphanRunId,
      ).length;
      expect(orphanReads).toBeGreaterThan(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'two late diffs clean',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled',
      );
    } finally {
      await replacement.close();
    }
  });

  it('an aborted signal abandons an admitted orphan honestly, and the child keeps its ledger', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const abort = new AbortController();
      abort.abort();
      await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
        signal: abort.signal,
      });
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      const record = childrenOf(replacement).record(orphanRunId);
      expect(record?.run.state).not.toBe('cancelled');
    } finally {
      await replacement.close();
    }
  });

  // #13753 I2: a worktree orphan's fold carries its merge outcome, as the
  // live wait's answer does; a shared or snapshot one's carries none (I3).
  it.each(['shared', 'worktree', 'snapshot'] as const)(
    'an admitted %s orphan never gets the fabricated answer: its own outcome folds',
    async (workspaceMode) => {
      await parkWedged(true);
      const first = await open('boot-2', false);
      try {
        const consumption: string[] = [];
        await settleTheChild(first);
        await resumeTurn(first, consumption).resumeAgentWaitRuns(
          [{ ...waitRun, functionCallId: 'call-1' }],
          'recovered',
          new AbortController().signal,
        );
        // The second kill lands exactly in the accepted window: call-2's
        // child is admitted durably, its wait checkpoint never minted. The
        // ledger id derives from promptId, exactly as the launcher derives it.
        const orphanRunId = `${PROMPT_ID}:call-2`;
        await childrenOf(first).admit({
          childRunId: orphanRunId,
          ownerScopeId: SESSION_ID,
          rootSessionId: SESSION_ID,
          completion: 'tool',
          description: 'second audit',
          prompt: 'review two',
          definition: {
            definitionId: 'hosted-agent/hosted-workspace-files/1',
            definitionRevision: 1,
            definitionDigest:
              first.authority.sessionHeader.definitionRef.digest,
          },
          workspaceMode,
          workingDirectory: '.',
          executionCallId: orphanRunId,
        });
      } finally {
        await first.close();
      }
      const replacement = await open('boot-3', false);
      try {
        const orphanRunId = `${PROMPT_ID}:call-2`;
        const children = childrenOf(replacement);
        await children.dispatchStarted(orphanRunId, {
          dispatchId: 'dispatch-2',
          runtime: { runtimeBindingId: 'binding-2', generation: '1' },
        });
        await children.attach(orphanRunId, 'child-session-2');
        await children.settleCompleted(orphanRunId, {
          result: Buffer.from('{"review":"two diffs are clean"}', 'utf8'),
          receipt: Buffer.from(
            JSON.stringify({
              stopReason: 'end_turn',
              workspace: {
                mode: 'worktree',
                childWorkspaceId: 'a'.repeat(32),
                outcome: 'merged',
                code: 'merged',
              },
            }),
            'utf8',
          ),
        });
        await children.accept(orphanRunId);
        const consumed: string[] = [];
        const filled = await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children,
          consume: (childRunId) => consumed.push(childRunId),
        });
        expect(filled).toBe(1);
        const projected = await replacement.sink.project();
        const callTwo = toolResultEntries(projected).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        );
        expect(JSON.stringify(callTwo?.message?.parts)).toContain(
          'two diffs are clean',
        );
        expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
          'cancelled',
        );
        const outcome =
          '[child workspace] merged into this Workspace as uncommitted changes.';
        if (workspaceMode === 'worktree')
          expect(JSON.stringify(callTwo?.message?.parts)).toContain(outcome);
        else
          expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
            '[child workspace]',
          );
        expect(children.acceptance(orphanRunId)).toBeDefined();
        // The fill's replay-safe marks rides outside the fold gate: the
        // relay's delivery advanced to accepted and the parent's
        // consumption queue received the run (R1-11). The wait's own
        // call-1 stays out of the fill — its marks belong to the wait arm
        // that already ran them.
        expect(children.record(orphanRunId)?.run.delivery?.state).toBe(
          'accepted',
        );
        expect(consumed).toEqual([orphanRunId]);
      } finally {
        await replacement.close();
      }
    },
  );

  // A started worktree orphan that failed tells the parent to inspect its
  // Workspace; a shared or snapshot one, or one that never started, adds
  // nothing.
  it.each([
    ['worktree', true, false, true],
    ['worktree', true, true, true],
    ['worktree', false, false, false],
    ['shared', true, false, false],
    ['snapshot', true, false, false],
    ['snapshot', true, true, false],
  ] as const)(
    'an ended admitted %s orphan (started: %s, cancelled: %s) folds the workspace line: %s',
    async (workspaceMode, started, cancelled, line) => {
      await parkWedged(true);
      const orphanRunId = `${PROMPT_ID}:call-2`;
      const first = await open('boot-2', false);
      try {
        const consumption: string[] = [];
        await settleTheChild(first);
        await resumeTurn(first, consumption).resumeAgentWaitRuns(
          [{ ...waitRun, functionCallId: 'call-1' }],
          'recovered',
          new AbortController().signal,
        );
        await childrenOf(first).admit({
          childRunId: orphanRunId,
          ownerScopeId: SESSION_ID,
          rootSessionId: SESSION_ID,
          completion: 'tool',
          description: 'second audit',
          prompt: 'review two',
          definition: {
            definitionId: 'hosted-agent/hosted-workspace-files/1',
            definitionRevision: 1,
            definitionDigest:
              first.authority.sessionHeader.definitionRef.digest,
          },
          workspaceMode,
          workingDirectory: '.',
          executionCallId: orphanRunId,
        });
        if (started) {
          await childrenOf(first).dispatchStarted(orphanRunId, {
            dispatchId: 'dispatch-2',
            runtime: { runtimeBindingId: 'binding-2', generation: '1' },
          });
          await childrenOf(first).attach(orphanRunId, 'child-session-2');
        }
        if (cancelled)
          await childrenOf(first).settleCancelled(orphanRunId, { started });
        else
          await childrenOf(first).settleFailed(orphanRunId, {
            stopReason: started ? 'child_failed' : 'creation_failed',
            reason: null,
            started,
          });
      } finally {
        await first.close();
      }
      const replacement = await open('boot-3', false);
      try {
        await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        });
        const projected = await replacement.sink.project();
        const callTwo = JSON.stringify(
          toolResultEntries(projected).find((entry) =>
            entry.message?.parts?.some(
              (part) => part.functionResponse?.id === 'call-2',
            ),
          )?.message?.parts,
        );
        expect(callTwo).toContain(
          cancelled ? 'Child agent run cancelled' : 'Child agent run failed',
        );
        if (line)
          expect(callTwo).toContain(
            "[child workspace] the child's changes did not land, unless the child had finished its work before this end and its merge landed them here. Inspect this Workspace before relying on the child's changes; work that did not land may be kept under refs/qwen/child-workspaces/.",
          );
        else expect(callTwo).not.toContain('[child workspace]');
      } finally {
        await replacement.close();
      }
    },
  );

  it('an oversized admitted-orphan answer folds with the truncation marker, never as an error', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const children = childrenOf(replacement);
      await children.dispatchStarted(orphanRunId, {
        dispatchId: 'dispatch-2',
        runtime: { runtimeBindingId: 'binding-2', generation: '1' },
      });
      await children.attach(orphanRunId, 'child-session-2');
      await children.settleCompleted(orphanRunId, {
        // Under the 65536-byte child-result limit (65513) yet over the
        // 64 KiB inline resource bound once wrapped in the record (~66000),
        // so the exact template predicate — not a caller lambda (R1-7) —
        // measures the fold that ships: halved down to fit with the marker.
        result: Buffer.from('{"review":"' + 'r'.repeat(65500) + '"}', 'utf8'),
        receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
      });
      await children.accept(orphanRunId);
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children,
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'truncated: the full result is on the acceptance record',
      );
      expect(children.acceptance(orphanRunId)).toBeDefined();
    } finally {
      await replacement.close();
    }
  });

  it("the wedged round's never-reached calls are answered by the gap fill, exactly once", async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      // The admitted wait folds first — only then does the round's true gap
      // stand out: call-2, which the dead loop never even admitted.
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      // A replayed fill is silent: the journaled set already carries both ids.
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(0);
      const projected = await replacement.sink.project();
      const results = toolResultEntries(projected);
      expect(results).toHaveLength(2);
      const callTwo = results.find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      // The recovery family's wording: nothing was cancelled — the owning
      // turn was interrupted (R1-49).
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'interrupted before this child agent was admitted',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled',
      );
      expect(
        toolResultEntries(projected).map((entry) => entry.parentUuid),
      ).toContain('assistant-1');
    } finally {
      await replacement.close();
    }
  });

  // A6 (G3): the child ledger is the never-started proof for an agent gap.
  // When the ledger adapter is unavailable (child-lane config/version drift
  // between generations), the fill must block — folding "never ran" would
  // answer unavailable evidence as proven absence.
  it('an agent gap with an unavailable child ledger blocks, never folds never-ran', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      // Only the wait's own fold landed; the agent gap owes an answer and
      // must not receive a fabricated one.
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
    } finally {
      await replacement.close();
    }
  });

  // A6 (R1-1): workflow launches ride the same child-run ledger as agent
  // calls (the module's other readers treat the two names as one family),
  // so the same unavailable-evidence block must cover them.
  it('a workflow gap with an unavailable child ledger blocks, never folds never-ran', async () => {
    await parkWedged(true, 'workflow');
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
    } finally {
      await replacement.close();
    }
  });

  // A6 (R1-2): the cancel route and the interrupted-turn settle funnel
  // pre-abort this fill so they terminate at once. Their exempted fold
  // names the unknown outcome — never "never ran" — and only the
  // live-signal continue route blocks.
  it('a pre-aborted fill answers the unknown outcome without the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const preAborted = new AbortController();
      preAborted.abort();
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
        signal: preAborted.signal,
      });
      expect(filled).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      const body = JSON.stringify(callTwo?.message?.parts);
      expect(body).toContain('outcome is unknown');
      expect(body).not.toContain('never ran');
    } finally {
      await replacement.close();
    }
  });

  // A6 (R2-1): the resumed-turn answer shares the ledger family's rule —
  // with the ledger unavailable it refuses the owed family call instead
  // of writing "The tool call never ran"; with the ledger present the
  // missing record stays the positive never-started proof and folds.
  it('the resumed-turn answer refuses a ledger-less family call and folds an honest never-ran with the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const error = await answerResumedTurnCalls({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children: undefined,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      expect((error as HostedToolRecoveryRequiredError).cause).toBe(
        'Child run ledger is unavailable; the gap cannot be proven never-started.',
      );
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id);
      expect(ids).toEqual(['call-1']);
      // The ledger-present control on the SAME owner (the refusal wrote
      // nothing): call-2 has no child_run record, which is positive
      // never-started evidence, so the answer folds.
      await expect(
        answerResumedTurnCalls({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      const fold = JSON.stringify(
        toolResultEntries(await replacement.sink.project()).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        )?.message?.parts,
      );
      expect(fold).toContain('never ran');
    } finally {
      await replacement.close();
    }
  });

  // A6 (R2-3): the interrupted-turn settle funnel must terminate, so its
  // ledger-less family gap folds the unknown-outcome answer — the funnel
  // never writes "never ran" for a call whose ledger it does not hold,
  // neither from the parked-round fill nor from the settlement's own
  // answering pass (an agent call in a round the wait never named).
  it('the interrupted-turn settle answers the unknown outcome for a ledger-less family gap', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      await replacement.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [{ functionCall: { id: 'call-3', name: 'agent', args: {} } }],
        },
      });
      await expect(
        settleInterruptedTurnRuntime({
          session: replacement,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          brokerOptions: undefined,
          toolProfile: true,
          children: undefined,
        }),
      ).resolves.toBeDefined();
      const toolResults = toolResultEntries(await replacement.sink.project());
      const folds = JSON.stringify(toolResults);
      expect(folds).toContain('outcome is unknown');
      expect(folds).not.toContain('never ran');
      const callThreeResponse = toolResults
        .flatMap((entry) => entry.message?.parts ?? [])
        .find((part) => part.functionResponse?.id === 'call-3')
        ?.functionResponse?.response;
      expect(callThreeResponse).toMatchObject({ executionStatus: 'unknown' });
    } finally {
      await replacement.close();
    }
  });

  it.each(['context_remember', 'context_forget'])(
    'folds a parked agent round personal memory write as unknown: %s',
    async (name) => {
      const first = await open('boot-1', true);
      try {
        await park(
          first,
          true,
          name,
          name === 'context_remember'
            ? { content: 'synthetic preference' }
            : { memoryId: 'entry', expectedContent: 'synthetic preference' },
        );
      } finally {
        await first.close();
      }
      const replacement = await open('boot-2', false);
      try {
        const fill = () =>
          fillParkedRoundAgentGaps({
            managed: replacement,
            sessionId: SESSION_ID,
            promptId: PROMPT_ID,
            cwd: root,
            gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
            children: childrenOf(replacement),
          });
        expect(await fill()).toBe(1);
        expect(await fill()).toBe(0);
        const response = toolResultEntries(await replacement.sink.project())
          .flatMap((entry) => entry.message?.parts ?? [])
          .find((part) => part.functionResponse?.id === 'call-2')!;
        expect(response.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
        expect(JSON.stringify(response)).toContain(
          'do not automatically retry',
        );
        expect(JSON.stringify(response)).not.toContain('never ran');
      } finally {
        await replacement.close();
      }
    },
  );

  // A6 (R2-1): the command-wait gap fill never reads the ledger, so a
  // family sibling of the command wait cannot be proven never started
  // without it — the live continue route refuses, the pre-aborted
  // terminating callers fold the unknown outcome.
  it.each([
    {
      name: 'refuses a ledger-less family sibling of a command wait, and answers the unknown outcome when pre-aborted',
      tool: 'agent',
    },
    {
      name: 'folds a parked command round personal memory remember as unknown',
      tool: 'context_remember',
    },
    {
      name: 'folds a parked command round personal memory forget as unknown',
      tool: 'context_forget',
    },
  ])('$name', async ({ tool }) => {
    const parkCommandWait = async (session: ManagedSession) => {
      const harness = createManagedHarnessHandle(session);
      const contentRef = await session.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'plan' }])),
      );
      const admissionRef = await session.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
          contentDigest: 'a'.repeat(64),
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
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'task_list', args: {} } },
            {
              functionCall: {
                id: 'call-2',
                name: tool,
                args:
                  tool === 'context_remember'
                    ? { content: 'synthetic preference' }
                    : tool === 'context_forget'
                      ? {
                          memoryId: 'entry',
                          expectedContent: 'synthetic preference',
                        }
                      : {},
              },
            },
          ],
        },
      });
      await harness.commitAwaitCommand(
        [
          {
            commandId: 'cmd-1',
            functionCallId: 'call-1',
            toolName: 'task_list',
            modelMessageId: 'assistant-1',
            folded: false,
          },
        ],
        { turnId: PROMPT_ID, promptId: PROMPT_ID },
        {
          holdsWorkspaceMount: false,
          attempt: { attemptId: 'attempt-1', routeRef: contentRef },
        },
      );
    };
    const commandsOf = (session: ManagedSession) =>
      new HostedSessionCommandSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        childrenOf(session),
        undefined,
      );
    const first = await open('boot-1', true);
    try {
      await parkCommandWait(first);
      const commands = commandsOf(first);
      const error = await fillParkedRoundCommandGaps({
        managed: first,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        commands,
        children: undefined,
      }).catch((cause: unknown) => cause);
      if (tool !== 'agent') {
        expect(error).toBe(1);
        const response = toolResultEntries(await first.sink.project())
          .flatMap((entry) => entry.message?.parts ?? [])
          .find((part) => part.functionResponse?.id === 'call-2')!;
        expect(response.functionResponse?.response?.['executionStatus']).toBe(
          'unknown',
        );
        expect(JSON.stringify(response)).toContain(
          'do not automatically retry',
        );
        expect(JSON.stringify(response)).not.toContain('never ran');
        return;
      }
      expect(error).toBeInstanceOf(HostedToolRecoveryRequiredError);
      // The refusal wrote nothing, so the same parked session serves the
      // pre-aborted arm: the terminating caller folds the unknown outcome.
      const preAborted = new AbortController();
      preAborted.abort();
      const filled = await fillParkedRoundCommandGaps({
        managed: first,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        commands,
        children: undefined,
        signal: preAborted.signal,
      });
      expect(filled).toBe(1);
      const callTwo = JSON.stringify(
        toolResultEntries(await first.sink.project()).find((entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
        )?.message?.parts,
      );
      expect(callTwo).toContain('outcome is unknown');
      expect(callTwo).not.toContain('never ran');
    } finally {
      await first.close();
    }
  });

  it('a non-agent gap with an unavailable child ledger keeps its honest fold', async () => {
    await parkWedged(true, 'write_file');
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: undefined,
      });
      expect(filled).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'interrupted before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  it('a replayed fill stays silent for a journaled agent gap even without the ledger', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      // The first fill lands the honest never-admitted answer with the
      // ledger present; a later generation whose child lane drifted away
      // replays the fill and must neither re-fold nor block.
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).resolves.toBe(1);
      await expect(
        fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: undefined,
        }),
      ).resolves.toBe(0);
      const ids = toolResultEntries(await replacement.sink.project())
        .flatMap((entry) => entry.message?.parts ?? [])
        .map((part) => part.functionResponse?.id)
        .sort();
      expect(ids).toEqual(['call-1', 'call-2']);
    } finally {
      await replacement.close();
    }
  });

  it('after the re-entry the durable basis stands clean for the next turn', async () => {
    await parkWedged();
    const replacement = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(replacement);
      await resumeTurn(replacement, consumption).resumeAgentWaitRuns(
        [waitRun],
        'recovered',
        new AbortController().signal,
      );
      // The model round the consumed wait owed may start at once: the
      // wedged parent is attachable again with no owed checkpoint debt —
      // the precondition the close cascade's child operations ride on.
      const harness = createManagedHarnessHandle(replacement);
      const runnable = await harness.ensureRunnable();
      expect(runnable.continuation.phase).toBe('model_output_committed');
      const nextAuthorization =
        await replacement.authority.harnessRunAuthorization();
      expect(nextAuthorization.status).toBe('runnable');
    } finally {
      await replacement.close();
    }
    // A cold open sees the same healthy basis: no blocked authorization,
    // no agent wait leak into the next turn boundary.
    const reopened = await open('boot-3', false);
    try {
      const authorization = await reopened.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { consumed: true },
        ]);
      }
    } finally {
      await reopened.close();
    }
  });

  it('the parked wait is never the cancellation-takeover short-circuit (R1-3)', async () => {
    const fresh = await open('boot-0', true);
    try {
      // Baseline: no checkpoint yet — the journal alone answers the park.
      await expect(parkNeedsNoRuntimeSettlement(fresh)).resolves.toBe(true);
      await park(fresh, false);
      // The dead wait owes the child runs their settlement: settling the
      // terminal record directly would strand the dangling functionCall
      // and orphan the ledger, so the separation must refuse — at once,
      // against the still-open owner whose durable wait predicates the
      // verdict.
      await expect(parkNeedsNoRuntimeSettlement(fresh)).resolves.toBe(false);
    } finally {
      await fresh.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
    // A cold open judges the same park the same way.
    const replacement = await open('boot-1', false);
    try {
      await expect(parkNeedsNoRuntimeSettlement(replacement)).resolves.toBe(
        false,
      );
    } finally {
      await replacement.close();
    }
  });

  it('a failed admitted orphan folds its terminal cause, never the never-admitted answer (R1-10)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
      // The orphan failed before its parent died: the poll's third exit
      // must fold that terminal cause, not mint a never-admitted record.
      await childrenOf(first).settleFailed(orphanRunId, {
        stopReason: 'quota_exceeded',
        reason: 'byte_limit',
        started: false,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'Child agent run failed',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'interrupted before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  it('a background-completion orphan folds the started receipt, never a poll (R1-24)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      // Background delegations complete through the task surface, never
      // the wait's poll: the sent-completion record is all the fill has.
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'sent',
        description: 'background audit',
        prompt: 'review later',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      const filled = await fillParkedRoundAgentGaps({
        managed: replacement,
        sessionId: SESSION_ID,
        promptId: PROMPT_ID,
        cwd: root,
        gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
        children: childrenOf(replacement),
      });
      expect(filled).toBe(1);
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      // The live background arm's started receipt names the task the
      // model should track — never the wait's abandoned answer nor the
      // never-admitted one.
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'started in the background',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled before the child agent finished',
      );
      expect(JSON.stringify(callTwo?.message?.parts)).not.toContain(
        'cancelled before this child agent was admitted',
      );
    } finally {
      await replacement.close();
    }
  });

  // #13858 R4-7/R3-8: the gap fill answers a workflow orphan with the
  // workflow kind, background receipt and terminal cause alike.
  it('a workflow orphan folds its own kind on both fill arms', async () => {
    await parkWedged(true);
    const first = await open('boot-2', false);
    try {
      await settleTheChild(first);
      await resumeTurn(first, []).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      const orphanRunId = await admitWorkflowChild(first, 'call-2', 'sent');
      expect(orphanRunId).toBe(`${PROMPT_ID}:call-2`);
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      expect(
        await fillParkedRoundAgentGaps({
          managed: replacement,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children: childrenOf(replacement),
        }),
      ).toBe(1);
      const callTwo = toolResultEntries(await replacement.sink.project()).find(
        (entry) =>
          entry.message?.parts?.some(
            (part) => part.functionResponse?.id === 'call-2',
          ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'Workflow child started in the background',
      );
    } finally {
      await replacement.close();
    }
  });

  it('the interrupted-turn settlement folds the wait and answers the gaps, replayed silently (R1-3)', async () => {
    await parkWedged(true);
    const replacement = await open('boot-2', false);
    try {
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      let results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(2);
      const texts = results.flatMap((entry) =>
        (entry.message?.parts ?? []).map((part) =>
          JSON.stringify(part.functionResponse?.response),
        ),
      );
      // call-1 meets the live arm's abandoned answer; call-2, never
      // admitted, meets the interruption's own wording (R1-49).
      expect(
        texts.some((text) =>
          text.includes('cancelled before the child agent finished'),
        ),
      ).toBe(true);
      expect(
        texts.some((text) =>
          text.includes('interrupted before this child agent was admitted'),
        ),
      ).toBe(true);
      const authorization =
        await replacement.authority.harnessRunAuthorization();
      expect(authorization.status).toBe('runnable');
      if (authorization.status === 'runnable') {
        expect(authorization.checkpoint.continuation.phase).toBe(
          'model_output_committed',
        );
        expect(authorization.checkpoint.agentWait?.runs).toMatchObject([
          { childRunId: CHILD_RUN_ID, consumed: true },
        ]);
      }
      // A replayed settlement is silent: the wait stands resolved and the
      // journal already carries both answers.
      const replayed = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(replayed.kind).toBe('ready');
      results = toolResultEntries(await replacement.sink.project());
      expect(results).toHaveLength(2);
    } finally {
      await replacement.close();
    }
  });

  function teamsOf(session: ManagedSession): HostedTeamSession {
    return new HostedTeamSession(
      { authority: session.authority, resources: session.resources },
      sessionKey,
      new HostedChildAgentSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
      ),
    );
  }

  // A batch of team calls parks nothing, so in yolo mode the checkpoint
  // never binds the Turn: the settlement still answers what committed and
  // leaves every other call to the answer core's orphan repair gives.
  it('the interrupted-turn settlement answers committed team calls on a checkpoint the Turn never bound', async () => {
    const first = await open('boot-1', true);
    try {
      const contentRef = await first.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'team up' }])),
      );
      const admissionRef = await first.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await first.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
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
      await createManagedHarnessHandle(first).ensureRunnable();
      const call = (id: string, name: string) => ({
        functionCall: { id, name, args: {} },
      });
      await first.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            call('call-2', 'team_create'),
            call('call-3', 'task_create'),
            call('call-6', 'read_file'),
          ],
        },
      });
      const teams = teamsOf(first);
      await teams.run(
        'team_create',
        { team_name: 'review' },
        `${PROMPT_ID}:call-2`,
      );
      await teams.run(
        'task_create',
        { subject: 'Audit', description: 'a' },
        `${PROMPT_ID}:call-3`,
      );
      const verdict = await first.authority.harnessRunAuthorization();
      expect(
        verdict.status === 'runnable'
          ? verdict.checkpoint.identity.turnId
          : null,
      ).not.toBe(PROMPT_ID);
    } finally {
      await first.close();
    }
    resetManagedRuntimeDispatchGatesForTest();
    const replacement = await open('boot-2', false);
    try {
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
        teams: teamsOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      const answers = new Map(
        toolResultEntries(await replacement.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-2')).toContain('committed its team change');
      expect(answers.get('call-3')).toContain('committed its team change');
      // A call that committed nothing keeps the answer its route gives.
      expect(answers.has('call-6')).toBe(false);
    } finally {
      await replacement.close();
    }
  }, 10_000);

  // A resuming route answers only the calls no Runtime settlement ever
  // will: a team or agent call that committed nothing is told it never
  // ran, a Runtime call stays with the checkpoint, and an admitted
  // foreground child is never told it did not start.
  it('answers a resumed Turn whole except its Runtime calls and admitted children', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            { functionCall: { id: 'call-2', name: 'read_file', args: {} } },
            { functionCall: { id: 'call-3', name: 'task_create', args: {} } },
            { functionCall: { id: 'call-4', name: 'agent', args: {} } },
          ],
        },
      });
      expect(
        await answerResumedTurnCalls({
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children: childrenOf(session),
          teams: teamsOf(session),
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      // call-1 is the admitted foreground child the wait owns.
      expect(answers.has('call-1')).toBe(false);
      expect(answers.has('call-2')).toBe(false);
      expect(answers.get('call-3')).toContain('The tool call never ran');
      expect(answers.get('call-4')).toContain('The tool call never ran');
    } finally {
      await session.close();
    }
  });

  // H4d-b: a send_message writes only to the journal before its answer,
  // like a team call: what it committed is answered as sent on every
  // route, and one that committed nothing is told it never ran where the
  // turn resumes.
  /** A workflow launch of call `callId`, admitted with `completion`. */
  async function admitWorkflowChild(
    session: ManagedSession,
    callId: string,
    completion: 'sent' | 'tool',
  ): Promise<string> {
    const childRunId = `${PROMPT_ID}:${callId}`;
    await childrenOf(session).admitWorkflow({
      childRunId,
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion,
      script: 'return 1;',
      args: null,
      definition: {
        definitionId: 'workflow/unnamed',
        definitionRevision: 1,
        definitionDigest: 'a'.repeat(64),
      },
      workingDirectory: '.',
      executionCallId: childRunId,
    });
    return childRunId;
  }

  // #13858 R3-9: a committed workflow launch is answered by what committed
  // on both the settling and the resuming route, exactly like an agent
  // launch — and its started receipt names the workflow kind (R4-7).
  it('answers an interrupted workflow launch by what it committed', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const background = await admitWorkflowChild(session, 'call-5', 'sent');
      await admitWorkflowChild(session, 'call-6', 'tool');
      await session.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: ['call-5', 'call-6', 'call-7'].map((id) => ({
            functionCall: { id, name: 'workflow', args: {} },
          })),
        },
      });
      const funnels = {
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children,
      };
      const answers = async () =>
        new Map(
          toolResultEntries(await session.sink.project()).flatMap((entry) =>
            (entry.message?.parts ?? []).map((part) => [
              part.functionResponse?.id,
              JSON.stringify(part.functionResponse?.response),
            ]),
          ),
        );
      expect(await answerCommittedTurnCalls(funnels)).toBe(1);
      expect((await answers()).get('call-5')).toContain(
        `Workflow child started in the background as ${children.taskIdOf(background)}`,
      );
      // The admitted foreground launch stays its wait's to answer.
      expect((await answers()).has('call-6')).toBe(false);
      expect(await answerResumedTurnCalls(funnels)).toBe(1);
      const resumed = await answers();
      expect(resumed.get('call-7')).toContain('The tool call never ran');
      expect(resumed.has('call-6')).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('answers an interrupted send_message by what it committed', async () => {
    const session = await open('boot-1', true);
    try {
      const contentRef = await session.resources.publish(
        'managed-input',
        Buffer.from(JSON.stringify([{ type: 'text', text: 'ask the child' }])),
      );
      const admissionRef = await session.resources.publish(
        'managed-admission',
        Buffer.from(JSON.stringify({ promptId: PROMPT_ID, digest: 'x' })),
      );
      await session.authority.submitInput(
        {
          operation: 'submitInput',
          commandId: PROMPT_ID,
          sessionKey,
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
      await createManagedHarnessHandle(session).ensureRunnable();
      const children = childrenOf(session);
      const childRunId = `${PROMPT_ID}:call-4`;
      await children.admit({
        childRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'sent',
        description: 'audit the diff',
        prompt: 'review the change',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-shell/1',
          definitionRevision: 1,
          definitionDigest:
            session.authority.sessionHeader.definitionRef.digest,
        },
        workingDirectory: '.',
        workspaceMode: 'shared',
        executionCallId: childRunId,
      });
      await children.dispatchStarted(childRunId, {
        dispatchId: 'dispatch-1',
        runtime: { runtimeBindingId: 'binding-1', generation: '1' },
      });
      await children.attach(childRunId, 'child-session-1');
      const sent = await children.sendToChild({
        taskId: children.taskIdOf(childRunId),
        text: 'also check the tests',
        messageId: sessionMessageId({
          senderSessionId: SESSION_ID,
          turnId: PROMPT_ID,
          callId: 'call-5',
        }),
        continuationRunId: `${PROMPT_ID}:call-5`,
        executionCallId: `${PROMPT_ID}:call-5`,
        closing: false,
      });
      expect(sent.kind).toBe('message');
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-6', name: 'send_message', args: {} },
            },
            { functionCall: { id: 'call-7', name: 'read_file', args: {} } },
          ],
        },
      });
      const funnels = {
        session,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        children,
        teams: teamsOf(session),
        messages: new HostedSessionMessageSession(
          { authority: session.authority, resources: session.resources },
          sessionKey,
          children,
          undefined,
        ),
      };
      const answers = async () =>
        new Map(
          toolResultEntries(await session.sink.project()).flatMap((entry) =>
            (entry.message?.parts ?? []).map((part) => [
              part.functionResponse?.id,
              JSON.stringify(part.functionResponse?.response),
            ]),
          ),
        );
      // A settling route answers only what committed.
      expect(await answerCommittedTurnCalls(funnels)).toBe(1);
      expect((await answers()).get('call-5')).toContain(
        `Message queued for delivery to child agent ${children.taskIdOf(childRunId)}`,
      );
      expect((await answers()).has('call-6')).toBe(false);
      // A resuming route also tells the one that committed nothing.
      expect(await answerResumedTurnCalls(funnels)).toBe(1);
      const resumed = await answers();
      expect(resumed.get('call-6')).toContain('The tool call never ran');
      expect(resumed.has('call-7')).toBe(false);
    } finally {
      await session.close();
    }
  });

  /** A background child of call `callId`, attached and running. */
  async function launchBackgroundChild(
    session: ManagedSession,
    callId: string,
  ): Promise<string> {
    const children = childrenOf(session);
    const childRunId = `${PROMPT_ID}:${callId}`;
    await children.admit({
      childRunId,
      ownerScopeId: SESSION_ID,
      rootSessionId: SESSION_ID,
      completion: 'sent',
      description: 'audit the diff',
      prompt: 'review the change',
      definition: {
        definitionId: 'hosted-agent/hosted-workspace-shell/1',
        definitionRevision: 1,
        definitionDigest: session.authority.sessionHeader.definitionRef.digest,
      },
      workingDirectory: '.',
      workspaceMode: 'shared',
      executionCallId: childRunId,
    });
    await children.dispatchStarted(childRunId, {
      dispatchId: `dispatch-${callId}`,
      runtime: { runtimeBindingId: 'binding-1', generation: '1' },
    });
    await children.attach(childRunId, `child-session-${callId}`);
    return childRunId;
  }

  function messageIdOf(callId: string): string {
    return sessionMessageId({
      senderSessionId: SESSION_ID,
      turnId: PROMPT_ID,
      callId,
    });
  }

  it('answers an interrupted send_message to the parent and a continuation by what they committed', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const childRunId = await launchBackgroundChild(session, 'call-4');
      await children.settleCompleted(childRunId, {
        result: Buffer.from('{"review":"clean"}', 'utf8'),
        receipt: Buffer.from('{"stopReason":"end_turn"}', 'utf8'),
      });
      await children.accept(childRunId, {});
      const continued = await children.sendToChild({
        taskId: children.taskIdOf(childRunId),
        text: 'now check the tests',
        messageId: messageIdOf('call-5'),
        continuationRunId: `${PROMPT_ID}:call-5`,
        executionCallId: `${PROMPT_ID}:call-5`,
        closing: false,
      });
      expect(continued.kind).toBe('continuation');
      const messages = new HostedSessionMessageSession(
        { authority: session.authority, resources: session.resources },
        sessionKey,
        children,
        { parentSessionId: randomUUID(), parentChildRunId: 'run-up' },
      );
      await messages.sendToParent({
        text: 'which branch?',
        messageId: messageIdOf('call-6'),
        executionCallId: `${PROMPT_ID}:call-6`,
        closing: false,
      });
      await session.sink.write({
        uuid: 'assistant-2',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-6', name: 'send_message', args: {} },
            },
          ],
        },
      });
      expect(
        await answerCommittedTurnCalls({
          session,
          sessionId: SESSION_ID,
          cwd: root,
          promptId: PROMPT_ID,
          children,
          messages,
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-5')).toContain(
        `continued it as ${children.taskIdOf(`${PROMPT_ID}:call-5`)}`,
      );
      expect(answers.get('call-6')).toContain(
        'Message queued for delivery to the parent agent',
      );
    } finally {
      await session.close();
    }
  });

  // The parked round's gap fill runs first on the continue, cancel and
  // funnel routes: a send_message that committed keeps the answer it
  // earned there too, and one that committed nothing gets the fill's.
  it('the parked-round gap fill answers a committed send_message by what it sent', async () => {
    const session = await open('boot-1', true);
    try {
      await park(session, false);
      const children = childrenOf(session);
      const childRunId = await launchBackgroundChild(session, 'call-4');
      expect(
        (
          await children.sendToChild({
            taskId: children.taskIdOf(childRunId),
            text: 'also check the tests',
            messageId: messageIdOf('call-5'),
            continuationRunId: `${PROMPT_ID}:call-5`,
            executionCallId: `${PROMPT_ID}:call-5`,
            closing: false,
          })
        ).kind,
      ).toBe('message');
      await session.sink.write({
        uuid: 'assistant-1',
        parentUuid: null,
        sessionId: SESSION_ID,
        timestamp: new Date().toISOString(),
        type: 'assistant',
        cwd: root,
        version: 'test',
        daemonPromptId: PROMPT_ID,
        message: {
          role: 'model',
          parts: [
            { functionCall: { id: 'call-1', name: 'agent', args: {} } },
            {
              functionCall: { id: 'call-5', name: 'send_message', args: {} },
            },
            {
              functionCall: { id: 'call-7', name: 'send_message', args: {} },
            },
          ],
        },
      });
      expect(
        await fillParkedRoundAgentGaps({
          managed: session,
          sessionId: SESSION_ID,
          promptId: PROMPT_ID,
          cwd: root,
          gapText: HOSTED_AGENT_CALL_NOT_REACHED_TEXT,
          children,
          messages: new HostedSessionMessageSession(
            { authority: session.authority, resources: session.resources },
            sessionKey,
            children,
            undefined,
          ),
        }),
      ).toBe(2);
      const answers = new Map(
        toolResultEntries(await session.sink.project()).flatMap((entry) =>
          (entry.message?.parts ?? []).map((part) => [
            part.functionResponse?.id,
            JSON.stringify(part.functionResponse?.response),
          ]),
        ),
      );
      expect(answers.get('call-5')).toContain(
        `Message queued for delivery to child agent ${children.taskIdOf(childRunId)}`,
      );
      expect(answers.get('call-7')).toContain(
        JSON.stringify(HOSTED_AGENT_CALL_NOT_REACHED_TEXT).slice(1, -1),
      );
      expect(answers.has('call-1')).toBe(false);
    } finally {
      await session.close();
    }
  });

  it('the interrupted-turn settlement does not wait on an admitted orphan (R3-1)', async () => {
    await parkWedged(true);
    const orphanRunId = `${PROMPT_ID}:call-2`;
    const first = await open('boot-2', false);
    try {
      const consumption: string[] = [];
      await settleTheChild(first);
      await resumeTurn(first, consumption).resumeAgentWaitRuns(
        [{ ...waitRun, functionCallId: 'call-1' }],
        'recovered',
        new AbortController().signal,
      );
      await childrenOf(first).admit({
        childRunId: orphanRunId,
        ownerScopeId: SESSION_ID,
        rootSessionId: SESSION_ID,
        completion: 'tool',
        description: 'second audit',
        prompt: 'review two',
        definition: {
          definitionId: 'hosted-agent/hosted-workspace-files/1',
          definitionRevision: 1,
          definitionDigest: first.authority.sessionHeader.definitionRef.digest,
        },
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: orphanRunId,
      });
    } finally {
      await first.close();
    }
    const replacement = await open('boot-3', false);
    try {
      // The admitted orphan never terminates in this test: the funnel's
      // settlement must fold the abandoned answer at once, exactly like
      // the takeover cancellation, not poll past its own settle.
      const settle = await settleInterruptedTurnRuntime({
        session: replacement,
        sessionId: SESSION_ID,
        cwd: root,
        promptId: PROMPT_ID,
        brokerOptions: undefined,
        toolProfile: true,
        children: childrenOf(replacement),
      });
      expect(settle.kind).toBe('ready');
      const projected = await replacement.sink.project();
      const callTwo = toolResultEntries(projected).find((entry) =>
        entry.message?.parts?.some(
          (part) => part.functionResponse?.id === 'call-2',
        ),
      );
      expect(JSON.stringify(callTwo?.message?.parts)).toContain(
        'cancelled before the child agent finished',
      );
      // The ledger keeps the orphan: it is abandoned, never revoked.
      const record = childrenOf(replacement).record(orphanRunId);
      expect(record).toBeDefined();
      expect(record?.run.state).not.toBe('cancelled');
    } finally {
      await replacement.close();
    }
  }, 10_000);
});
