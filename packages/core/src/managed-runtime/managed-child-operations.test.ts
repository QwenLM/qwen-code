/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ManagedSessionRecordError } from './managed-session-records.js';
import {
  isChildRunStart,
  isChildRunSuccessor,
  parseChildRun,
  type ChildAgentRun,
  type ChildSessionRun,
} from './managed-child-run-record.js';
import {
  isChildAcceptanceStart,
  isChildAcceptanceSuccessor,
  parseChildAcceptance,
} from './managed-child-acceptance-record.js';
import {
  MANAGED_CHILD_LIMITS,
  admitChildLaunch,
  admitsPublicChildMcpTool,
  childAcceptanceBody,
  childAcceptanceConsumedBody,
  childAttachBody,
  childCancelBody,
  childContinuationBody,
  childDeliveryBody,
  childDispatchBody,
  childFailBody,
  childLaunchBody,
  childRecoveryBlockedBody,
  childSettleCompletedBody,
  childStopRequestedBody,
  decodeChildLaunchEnvelope,
  decodeWorkflowLaunchEnvelope,
  encodeChildLaunchEnvelope,
  encodeWorkflowLaunchEnvelope,
  parsePublicChildExtensionAgent,
  workflowLaunchBody,
} from './managed-child-operations.js';
import type { ManagedSessionDurableRef } from './managed-session-records.js';

const DEFINITION = {
  definitionId: 'agent-main',
  definitionRevision: 3,
  definitionDigest: 'f'.repeat(64),
};

function ref(kind: string, id: string): ManagedSessionDurableRef {
  return Object.freeze({
    resourceId: id,
    kind,
    schemaVersion: 1,
    byteLength: 2,
    digest: 'c'.repeat(64),
  });
}

const INPUT = ref('managed-input', 'input-1');
const RESULT = ref('managed-child-result', 'result-1');
const RECEIPT = ref('managed-runtime-receipt', 'receipt-1');
const BINDING = { runtimeBindingId: 'binding-1', generation: '1' };

function launch(): ChildAgentRun {
  return childLaunchBody({
    childRunId: 'run-1',
    ownerScopeId: 'scope-main',
    rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
    completion: 'sent',
    inputRef: INPUT,
    workspaceMode: 'shared',
    workingDirectory: '.',
    executionCallId: 'call-1',
    definition: DEFINITION,
  });
}

function chain(
  ...steps: Array<(previous: ChildSessionRun) => ChildSessionRun>
) {
  const bodies: ChildSessionRun[] = [launch()];
  for (const step of steps) bodies.push(step(bodies[bodies.length - 1]!));
  return bodies;
}

function expectValidChain(bodies: readonly ChildSessionRun[]) {
  expect(isChildRunStart(bodies[0])).toBe(true);
  for (const body of bodies) expect(parseChildRun(body)).toBeDefined();
  for (let index = 1; index < bodies.length; index++) {
    expect(
      isChildRunSuccessor(bodies[index - 1], bodies[index]),
      `revision ${index + 1} must follow`,
    ).toBe(true);
  }
}

describe('managed child operations (H4b)', () => {
  describe('launch envelope', () => {
    it('round-trips the bounded envelope', () => {
      const envelope = {
        description: 'audit the diff',
        prompt: 'review the change',
        definition: DEFINITION,
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(envelope)),
      ).toEqual(envelope);
    });

    it('round-trips a closed public snapshot without changing legacy envelopes', () => {
      const publicLaunch = {
        version: 1 as const,
        sourcePromptId: 'prompt-1',
        approvalMode: 'auto-edit' as const,
        approvalRevision: 7,
        modelId: 'model-1',
        modelRevision: 2,
        modelRoute: {
          authType: 'openai',
          endpointDigest: 'a'.repeat(64),
          providerPin: 'b'.repeat(64),
        },
        skillsRef: null,
      };
      const envelope = {
        description: 'audit',
        prompt: 'review',
        definition: DEFINITION,
        publicLaunch,
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(envelope)),
      ).toEqual(envelope);
      const origin = { modelId: 'source-model', ...publicLaunch.modelRoute };
      const fallbackEnvelope = {
        ...envelope,
        publicLaunch: {
          ...publicLaunch,
          modelRoute: { ...publicLaunch.modelRoute, origin },
        },
      };
      expect(
        decodeChildLaunchEnvelope(encodeChildLaunchEnvelope(fallbackEnvelope)),
      ).toEqual(fallbackEnvelope);
      for (const invalid of [
        null,
        { ...origin, extra: true },
        { ...origin, modelId: ' ' },
        { ...origin, providerPin: 'bad' },
      ]) {
        expect(() =>
          encodeChildLaunchEnvelope({
            ...fallbackEnvelope,
            publicLaunch: {
              ...fallbackEnvelope.publicLaunch,
              modelRoute: {
                ...publicLaunch.modelRoute,
                origin: invalid as typeof origin,
              },
            },
          }),
        ).toThrow();
      }
      for (const patch of [
        { extra: true },
        { version: '1' },
        { version: true },
        { version: ['1'] },
        { approvalMode: ['yolo'] },
        { approvalRevision: -1 },
        { modelRevision: Number.MAX_SAFE_INTEGER + 1 },
        { sourcePromptId: ' ' },
        { modelId: '中'.repeat(200) },
        { skillsRef: {} },
      ]) {
        const bytes = Buffer.from(
          JSON.stringify({
            ...envelope,
            publicLaunch: { ...publicLaunch, ...patch },
          }),
        );
        expect(() => decodeChildLaunchEnvelope(bytes)).toThrow();
      }
    });

    it('refuses an oversized description and envelope', () => {
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd'.repeat(MANAGED_CHILD_LIMITS.maxDescriptionBytes + 1),
          prompt: 'p',
          definition: DEFINITION,
        }),
      ).toThrow('byte_limit');
      // The at-limit description encodes without a throw — a bound that
      // only rejects would leave the lawful window untested.
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd'.repeat(MANAGED_CHILD_LIMITS.maxDescriptionBytes),
          prompt: 'p',
          definition: DEFINITION,
        }),
      ).not.toThrow();
      expect(() =>
        encodeChildLaunchEnvelope({
          description: 'd',
          prompt: 'p'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes),
          definition: DEFINITION,
        }),
      ).toThrow('byte_limit');
    });

    it('refuses malformed envelope bytes', () => {
      for (const bytes of [
        Buffer.from('not json', 'utf8'),
        Buffer.from('[]', 'utf8'),
        Buffer.from('{"description":"d"}', 'utf8'),
        Buffer.from(
          JSON.stringify({
            description: 1,
            prompt: 'p',
            definition: DEFINITION,
          }),
          'utf8',
        ),
        Buffer.from(
          JSON.stringify({ description: 'd', prompt: 'p', definition: {} }),
          'utf8',
        ),
      ]) {
        expect(() => decodeChildLaunchEnvelope(bytes)).toThrow('Child launch');
      }
    });
  });

  describe('launch admission', () => {
    const base: Parameters<typeof admitChildLaunch>[0] = {
      closing: false,
      depth: 1,
      activeInScope: 0,
      launchedInScope: 0,
      envelopeBytes: 100,
      workspaceMode: 'shared',
      childWorkspaces: false,
      childSnapshots: false,
      sameDefinition: true,
    };

    it('admits the default launch', () => {
      expect(admitChildLaunch(base)).toEqual({ admitted: true });
    });

    it('admits a worktree launch only on a host that serves child Workspaces', () => {
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'worktree',
          childWorkspaces: true,
        }),
      ).toEqual({ admitted: true });
      expect(admitChildLaunch({ ...base, workspaceMode: 'worktree' })).toEqual({
        admitted: false,
        reason: 'workspace_mode',
      });
      // Child Workspaces alone never admit a snapshot (#13753 I3).
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childWorkspaces: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
    });

    it('admits a snapshot launch only on a host that serves child Workspaces and snapshots', () => {
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childWorkspaces: true,
          childSnapshots: true,
        }),
      ).toEqual({ admitted: true });
      // The snapshot flag counts only beside the child Workspace one.
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'snapshot',
          childSnapshots: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
      // And it changes nothing for the other modes.
      expect(
        admitChildLaunch({
          ...base,
          workspaceMode: 'worktree',
          childSnapshots: true,
        }),
      ).toEqual({ admitted: false, reason: 'workspace_mode' });
      expect(admitChildLaunch({ ...base, childSnapshots: true })).toEqual({
        admitted: true,
      });
    });

    it('refuses each violation with its own reason', () => {
      const cases: Array<[Partial<typeof base>, string]> = [
        [{ closing: true }, 'closing'],
        [{ workspaceMode: 'snapshot' }, 'workspace_mode'],
        [{ workspaceMode: 'worktree' }, 'workspace_mode'],
        [{ sameDefinition: false }, 'definition_scope'],
        [{ depth: 2 }, 'depth_limit'],
        [
          { activeInScope: MANAGED_CHILD_LIMITS.maxActivePerScope },
          'count_limit',
        ],
        [
          { launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope },
          'budget_exhausted',
        ],
        [
          { envelopeBytes: MANAGED_CHILD_LIMITS.maxEnvelopeBytes + 1 },
          'byte_limit',
        ],
      ];
      for (const [patch, reason] of cases) {
        expect(admitChildLaunch({ ...base, ...patch })).toEqual({
          admitted: false,
          reason,
        });
      }
    });

    it('spends the launch budget on every launch, ended ones included', () => {
      expect(
        admitChildLaunch({
          ...base,
          launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope - 1,
        }),
      ).toEqual({ admitted: true });
      // A spent budget never recovers, so it wins over the concurrency
      // cap, which a later launch may find cleared.
      expect(
        admitChildLaunch({
          ...base,
          activeInScope: MANAGED_CHILD_LIMITS.maxActivePerScope,
          launchedInScope: MANAGED_CHILD_LIMITS.maxLaunchesPerScope,
        }),
      ).toEqual({ admitted: false, reason: 'budget_exhausted' });
    });
  });

  describe('run revision builders', () => {
    it('builds the full sent-arm pipeline as a valid chain', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'accepted'),
        (p) => childDeliveryBody(p, 'consumed'),
      );
      expectValidChain(bodies);
      const settled = parseChildRun(bodies[3]!);
      if (settled.kind !== 'child_agent') throw new Error('kind');
      expect(settled.stopReason).toBe('completed');
      expect(settled.run.delivery).toEqual({
        target: 'session',
        state: 'accepting',
      });
    });

    it('records the launch workspace mode the producer names', () => {
      const worktree = childLaunchBody({
        childRunId: 'run-1',
        ownerScopeId: 'scope-main',
        rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
        completion: 'sent',
        inputRef: INPUT,
        workspaceMode: 'worktree',
        workingDirectory: '.',
        executionCallId: 'call-1',
        definition: DEFINITION,
      });
      expect(isChildRunStart(worktree)).toBe(true);
      expect((parseChildRun(worktree) as ChildAgentRun).workspaceMode).toBe(
        'worktree',
      );
      expect(worktree).toEqual({ ...launch(), workspaceMode: 'worktree' });
    });

    it('builds the cancel cascade as a valid chain', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childStopRequestedBody(p),
        (p) => childCancelBody(p, { started: false }),
      );
      expectValidChain(bodies);
      const cancelled = parseChildRun(bodies[3]!);
      if (cancelled.kind !== 'child_agent') throw new Error('kind');
      expect(cancelled.stopReason).toBe('stop_requested');
      expect(cancelled.run.execution).toBe('not_started_proven');
      expect(cancelled.run.delivery).toEqual({
        target: 'session',
        state: 'cancelled',
      });
    });

    it('builds a post-attach cancel and proven failures', () => {
      expectValidChain(
        chain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: true }),
        ),
      );
      expectValidChain([
        launch(),
        childFailBody(launch(), {
          stopReason: 'creation_failed',
          reason: null,
          started: false,
        }),
      ]);
      expectValidChain([
        launch(),
        childFailBody(launch(), {
          stopReason: 'quota_exceeded',
          reason: 'count_limit',
          started: false,
        }),
      ]);
      expectValidChain(
        chain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) =>
            childFailBody(p, {
              stopReason: 'child_failed',
              reason: null,
              started: true,
            }),
        ),
      );
    });

    it('builds the recovery-blocked settlement over a lost generation', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, {
            dispatchId: 'dispatch-1',
            runtime: BINDING,
          }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childRecoveryBlockedBody(p, {
            reason: 'runtime_lost',
            childSessionId: 'session-child',
          }),
      );
      expectValidChain(bodies);
      const blocked = parseChildRun(bodies[3]!);
      if (blocked.kind !== 'child_agent') throw new Error('kind');
      expect(blocked.run.state).toBe('recovery_blocked');
      expect(blocked.run.reason).toBe('runtime_lost');
      expect(blocked.run.execution).toBe('outcome_unknown');
      // Blocked, never ended: no stop reason, and the delivery stays open
      // — the run can still settle if evidence of it ever arrives.
      expect(blocked.stopReason).toBeNull();
      expect(blocked.run.delivery).toEqual({
        target: 'session',
        state: 'planned',
      });
      // A replay restating the same Session is the same revision; a
      // different one conflicts instead of renaming it.
      expect(
        childRecoveryBlockedBody(bodies[2]!, {
          reason: 'runtime_lost',
          childSessionId: 'session-child',
        }),
      ).toEqual(bodies[3]);
      expect(() =>
        childRecoveryBlockedBody(bodies[2]!, {
          reason: 'runtime_lost',
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
    });

    it('names the minted Session on never-started settlements', () => {
      const failed = childFailBody(launch(), {
        stopReason: 'creation_failed',
        reason: null,
        started: false,
        childSessionId: 'session-child',
      });
      expect(failed.childSessionId).toBe('session-child');
      expectValidChain([launch(), failed]);
      // A replay restating the same Session is the same revision, a
      // different one conflicts instead of renaming it.
      const restated = childFailBody(failed, {
        stopReason: 'creation_failed',
        reason: null,
        started: false,
        childSessionId: 'session-child',
      });
      expect(restated).toEqual(failed);
      expect(() =>
        childFailBody(failed, {
          stopReason: 'creation_failed',
          reason: null,
          started: false,
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
      const cancelled = childCancelBody(launch(), {
        started: false,
        childSessionId: 'session-child',
      });
      expect(cancelled.childSessionId).toBe('session-child');
      expect(cancelled.stopReason).toBe('stop_requested');
      expectValidChain([launch(), cancelled]);
      expect(() =>
        childCancelBody(cancelled, {
          started: false,
          childSessionId: 'session-other',
        }),
      ).toThrow(ManagedSessionRecordError);
    });

    it('allows the pre-acceptance unknown delivery step', () => {
      const bodies = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'unknown'),
      );
      expectValidChain(bodies);
    });
  });

  describe('acceptance builders', () => {
    it('builds the settled acceptance and its only successor', () => {
      const settled = chain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
      );
      const child = settled[settled.length - 1]!;
      const accepted = childAcceptanceBody(child, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(parseChildAcceptance(accepted)).toBeDefined();
      expect(isChildAcceptanceStart(accepted)).toBe(true);
      expect(accepted.parentExecutionCallId).toBeNull();
      const consumed = childAcceptanceConsumedBody(accepted);
      expect(isChildAcceptanceSuccessor(accepted, consumed)).toBe(true);
      expect(parseChildAcceptance(consumed).run.delivery).toEqual({
        target: 'session',
        state: 'consumed',
      });
    });

    it('attaches the original call on a tool-completion acceptance', () => {
      const launched = childLaunchBody({
        childRunId: 'run-1',
        ownerScopeId: 'scope-main',
        rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
        completion: 'tool',
        inputRef: INPUT,
        workspaceMode: 'shared',
        workingDirectory: '.',
        executionCallId: 'call-1',
        definition: DEFINITION,
      });
      const accepting = childAcceptanceBody(launched, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(accepting.parentExecutionCallId).toBe('call-1');
    });
  });

  describe('continueChildRun (H4d)', () => {
    it('opens a new run that keeps the predecessor identities', () => {
      const completed = chain(
        (previous) =>
          childDispatchBody(previous, {
            dispatchId: 'dispatch-1',
            runtime: BINDING,
          }),
        (previous) =>
          childAttachBody(previous, { childSessionId: 'session-child' }),
        (previous) =>
          childSettleCompletedBody(previous, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
      ).at(-1)!;
      const next = ref('managed-input', 'input-2');
      const continuation = childContinuationBody(completed, {
        childRunId: 'run-2',
        completion: 'tool',
        inputRef: next,
        executionCallId: 'call-2',
      });
      expect(isChildRunStart(continuation)).toBe(true);
      expect(continuation).toEqual({
        ...launch(),
        childRunId: 'run-2',
        completion: 'tool',
        inputRef: next,
        predecessorChildRunId: 'run-1',
        run: { ...launch().run, executionCallId: 'call-2' },
      });
      expect(Object.isFrozen(continuation)).toBe(true);
      // The kind, depth and isolation follow the predecessor, never the
      // launch defaults.
      const nested = childContinuationBody(
        {
          ...completed,
          kind: 'workflow',
          depth: 2,
          workspaceMode: 'snapshot',
        },
        {
          childRunId: 'run-2',
          completion: 'sent',
          inputRef: next,
          executionCallId: 'call-2',
        },
      );
      expect(nested).toMatchObject({
        kind: 'workflow',
        depth: 2,
        workspaceMode: 'snapshot',
      });
    });
  });
});

describe('managed workflow child operations (#13803)', () => {
  const WORKFLOW_DEFINITION = {
    definitionId: 'workflow/audit',
    definitionRevision: 1,
    definitionDigest: 'a'.repeat(64),
  };
  const SCRIPT = 'return args.x + 1;';

  function workflowLaunch(): ChildSessionRun {
    return workflowLaunchBody({
      childRunId: 'run-1',
      ownerScopeId: 'scope-main',
      rootSessionId: '550e8400-e29b-41d4-a716-446655440000',
      completion: 'sent',
      inputRef: INPUT,
      workingDirectory: '.',
      executionCallId: 'call-1',
      definition: WORKFLOW_DEFINITION,
    });
  }

  function workflowChain(
    ...steps: Array<(previous: ChildSessionRun) => ChildSessionRun>
  ) {
    const bodies: ChildSessionRun[] = [workflowLaunch()];
    for (const step of steps) bodies.push(step(bodies[bodies.length - 1]!));
    return bodies;
  }

  describe('workflow launch envelope', () => {
    it('round-trips definition, script and args, with args null when absent', () => {
      const envelope = {
        definition: WORKFLOW_DEFINITION,
        script: SCRIPT,
        args: { x: 1 },
      };
      expect(
        decodeWorkflowLaunchEnvelope(encodeWorkflowLaunchEnvelope(envelope)),
      ).toEqual(envelope);
      expect(
        decodeWorkflowLaunchEnvelope(
          encodeWorkflowLaunchEnvelope({
            definition: WORKFLOW_DEFINITION,
            script: SCRIPT,
            args: undefined,
          }),
        ),
      ).toEqual({ ...envelope, args: null });
    });

    it('refuses an oversized envelope and non-serializable args', () => {
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes),
          args: null,
        }),
      ).toThrow('byte_limit');
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: null,
        }),
      ).not.toThrow();
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: cyclic,
        }),
      ).toThrow(ManagedSessionRecordError);
      // R1-14: exactly-at-limit is lawful — the check uses `>`, and its
      // exact-boundary window needs no rescaling. The same byte over even
      // one more must refuse.
      const baseline = Buffer.byteLength(
        JSON.stringify({
          definition: WORKFLOW_DEFINITION,
          script: '',
          args: null,
        }),
        'utf8',
      );
      const slack = MANAGED_CHILD_LIMITS.maxEnvelopeBytes - baseline;
      expect(slack).toBeGreaterThan(0);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(slack),
          args: null,
        }),
      ).not.toThrow();
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: 's'.repeat(slack + 1),
          args: null,
        }),
      ).toThrow('byte_limit');
      // The bound counts UTF-8 bytes, not UTF-16 units: three-byte
      // characters that fit the slack as units still refuse as bytes
      // (#13858 R2-8).
      const wide = '界'.repeat(Math.floor(slack / 3) + 1);
      expect(wide.length).toBeLessThanOrEqual(slack);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: wide,
          args: null,
        }),
      ).toThrow('byte_limit');
      // R1-6: a function or a symbol in args must throw here — without the
      // replacer `JSON.stringify` silently drops those members and the
      // encoder would emit bytes its own decoder refuses, or (worse)
      // truncated launch evidence. A plain object stays a weapon's
      // negative control.
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: { cb: () => undefined, x: 1 },
        }),
      ).toThrow(ManagedSessionRecordError);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: () => undefined,
        }),
      ).toThrow(ManagedSessionRecordError);
      expect(() =>
        encodeWorkflowLaunchEnvelope({
          definition: WORKFLOW_DEFINITION,
          script: SCRIPT,
          args: { s: Symbol('k'), x: 1 },
        }),
      ).toThrow(ManagedSessionRecordError);
      // R1-36: JSON.stringify writes a non-finite number as null, which
      // would commit an argument the caller never passed.
      for (const n of [Infinity, -Infinity, NaN]) {
        expect(() =>
          encodeWorkflowLaunchEnvelope({
            definition: WORKFLOW_DEFINITION,
            script: SCRIPT,
            args: { n: [n] },
          }),
        ).toThrow(ManagedSessionRecordError);
      }
    });

    it('refuses malformed envelope bytes', () => {
      for (const [bytes, message] of [
        [Buffer.from('not json', 'utf8'), 'must be JSON'],
        [Buffer.from('[]', 'utf8'), 'must be a JSON object'],
        [Buffer.from('{"script":"s"}', 'utf8'), 'must have exactly'],
        [
          Buffer.from(
            JSON.stringify({ definition: WORKFLOW_DEFINITION, script: SCRIPT }),
            'utf8',
          ),
          'must have exactly',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {},
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'must have exactly the keys',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: { ...WORKFLOW_DEFINITION, extra: true },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'must have exactly the keys',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {
                ...WORKFLOW_DEFINITION,
                definitionDigest: 'F'.repeat(64),
              },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'digest',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: {
                ...WORKFLOW_DEFINITION,
                definitionRevision: 0,
              },
              script: SCRIPT,
              args: null,
            }),
            'utf8',
          ),
          'integer from 1 or more',
        ],
        [
          Buffer.from(
            JSON.stringify({
              definition: WORKFLOW_DEFINITION,
              script: '',
              args: null,
            }),
            'utf8',
          ),
          'must be non-empty text',
        ],
      ] as const) {
        expect(() => decodeWorkflowLaunchEnvelope(bytes)).toThrow(message);
      }
    });
  });

  describe('workflow run revision builders', () => {
    it('opens with the pin from revision 1, as the contract requires', () => {
      const launch = workflowLaunch();
      expect(launch.kind).toBe('workflow');
      expect(isChildRunStart(launch)).toBe(true);
      expect(launch.run.definition).toEqual(WORKFLOW_DEFINITION);
      expect(launch.depth).toBe(1);
      expect(launch.workspaceMode).toBe('shared');
      // H4c's parse rule: a first revision without the pin is refused.
      expect(() =>
        parseChildRun({
          ...launch,
          run: { ...launch.run, definition: null },
        }),
      ).toThrow('Workflow run must pin its workflow definition from launch.');
    });

    it('replays the full sent-arm pipeline over a workflow chain', () => {
      const bodies = workflowChain(
        (p) =>
          childDispatchBody(p, { dispatchId: 'dispatch-1', runtime: BINDING }),
        (p) => childAttachBody(p, { childSessionId: 'session-child' }),
        (p) =>
          childSettleCompletedBody(p, {
            resultRef: RESULT,
            terminalReceiptRef: RECEIPT,
          }),
        (p) => childDeliveryBody(p, 'accepted'),
        (p) => childDeliveryBody(p, 'consumed'),
      );
      expectValidChain(bodies);
      const settled = parseChildRun(bodies[3]!);
      if (settled.kind !== 'workflow') throw new Error('kind');
      expect(settled.stopReason).toBe('completed');
      expect(settled.run.delivery).toEqual({
        target: 'session',
        state: 'accepting',
      });
      const acceptance = childAcceptanceBody(bodies[3]!, {
        contentRef: RESULT,
        terminalReceiptRef: RECEIPT,
      });
      expect(isChildAcceptanceStart(acceptance)).toBe(true);
      expect(
        isChildAcceptanceSuccessor(
          acceptance,
          childAcceptanceConsumedBody(acceptance),
        ),
      ).toBe(true);
    });

    it('replays the cancel cascade and proven failures over a workflow chain', () => {
      expectValidChain(
        workflowChain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: false }),
        ),
      );
      expectValidChain(
        workflowChain(
          (p) =>
            childDispatchBody(p, {
              dispatchId: 'dispatch-1',
              runtime: BINDING,
            }),
          (p) => childAttachBody(p, { childSessionId: 'session-child' }),
          (p) =>
            childFailBody(p, {
              stopReason: 'child_failed',
              reason: null,
              started: true,
            }),
        ),
      );
      const cancelled = parseChildRun(
        workflowChain(
          (p) => childStopRequestedBody(p),
          (p) => childCancelBody(p, { started: false }),
        ).at(-1)!,
      );
      if (cancelled.kind !== 'workflow') throw new Error('kind');
      expect(cancelled.stopReason).toBe('stop_requested');
      expect(cancelled.run.delivery).toEqual({
        target: 'session',
        state: 'cancelled',
      });
    });
  });

  describe('admitsPublicChildMcpTool', () => {
    it('matches both qualified serverId and package-local server names and enforces denials across both', () => {
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          [],
          'review',
        ),
      ).toBe(true);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          [],
          'review',
        ),
      ).toBe(true);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__review:demo__*'],
          'review',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__demo__echo'],
          'review',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          ['mcp__review:demo'],
          'review',
        ),
      ).toBe(false);
    });

    it('treats flattened and dotted server spellings as one deny form', () => {
      expect(
        admitsPublicChildMcpTool(
          'files',
          'read',
          ['mcp__suite:files__read'],
          ['mcp__suite_files__*'],
          'suite',
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'files',
          'read',
          ['mcp__suite:files__read'],
          ['mcp__suite.files__*'],
          'suite',
        ),
      ).toBe(false);
    });

    it('denies every MCP tool for the mcp__* and mcp__*__* spellings', () => {
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__demo__echo'],
          ['mcp__*__*'],
        ),
      ).toBe(false);
      expect(
        admitsPublicChildMcpTool(
          'demo',
          'echo',
          ['mcp__review:demo__echo'],
          ['mcp__*'],
          'review',
        ),
      ).toBe(false);
    });
  });
});

describe('parsePublicChildExtensionAgent', () => {
  const validGrant = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    serverName: 'files',
    configurationId: 'suite:files-1',
    operationName: 'read',
    definitionDigest: 'a'.repeat(64),
    inputSchemaDigest: 'b'.repeat(64),
    catalogRef: ref('managed-mcp-catalog', 'catalog-1'),
    ...overrides,
  });

  const validDescriptor = (
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    configRevision: 1,
    bundleRef: ref('managed-extension-config-bundle', 'bundle-1'),
    pin: {
      extensionId: 'suite',
      packageRevision: 1,
      packageDigest: 'd'.repeat(64),
    },
    contributionsRef: ref('managed-extension-contributions', 'contrib-1'),
    agentName: 'reader',
    toolNames: ['read_file'],
    ...overrides,
  });

  const omitGrantKey = (key: string): Record<string, unknown> => {
    const copy = validGrant();
    delete copy[key];
    return copy;
  };

  it('accepts a valid descriptor baseline, distinct grant pairs, and the 256-grant boundary', () => {
    const withoutGrants = parsePublicChildExtensionAgent(validDescriptor());
    expect(withoutGrants.mcpGrants).toBeUndefined();
    expect(Object.isFrozen(withoutGrants)).toBe(true);

    const grants = [
      validGrant({
        configurationId: 'c'.repeat(160),
        serverName: `${'s'.repeat(125)}_v1`,
        operationName: 'o'.repeat(128),
      }),
      validGrant({ serverName: 'files', operationName: 'read' }),
      validGrant({ serverName: 'files', operationName: 'list' }),
      validGrant({ serverName: 'search_v1', operationName: 'read' }),
    ];
    const withGrants = parsePublicChildExtensionAgent(
      validDescriptor({ mcpGrants: grants }),
    );
    expect(withGrants.mcpGrants).toEqual(grants);
    expect(Object.isFrozen(withGrants.mcpGrants)).toBe(true);
    expect(Object.isFrozen(withGrants.mcpGrants?.[0])).toBe(true);

    const maxGrants = Array.from({ length: 256 }, (_, index) =>
      validGrant({ operationName: `op_${index}` }),
    );
    const atLimit = parsePublicChildExtensionAgent(
      validDescriptor({ mcpGrants: maxGrants }),
    );
    expect(atLimit.mcpGrants).toHaveLength(256);
  });

  it.each<[string, unknown, string | RegExp]>([
    ['empty array', [], 'Invalid extension MCP grants.'],
    ['non-array string', 'not-an-array', 'Invalid extension MCP grants.'],
    ['null mcpGrants', null, 'Invalid extension MCP grants.'],
    [
      'explicit undefined mcpGrants',
      undefined,
      'Invalid extension MCP grants.',
    ],
    [
      'more than 256 grants',
      Array.from({ length: 257 }, (_, index) =>
        validGrant({ operationName: `op_${index}` }),
      ),
      'Invalid extension MCP grants.',
    ],
    ['null grant entry', [null], 'Invalid extension MCP grant.'],
    [
      'primitive grant entry',
      ['not-an-object'],
      'Invalid extension MCP grant.',
    ],
    ['array grant entry', [[]], 'Invalid extension MCP grant.'],
    [
      'extra key on grant',
      [{ ...validGrant(), unexpected: true }],
      'Invalid extension MCP grant.',
    ],
    [
      'missing configurationId key',
      [omitGrantKey('configurationId')],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string configurationId',
      [validGrant({ configurationId: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty configurationId',
      [validGrant({ configurationId: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in configurationId',
      [validGrant({ configurationId: 'suite/files' })],
      'Invalid extension MCP grant.',
    ],
    [
      'configurationId exceeding 160 characters',
      [validGrant({ configurationId: 'c'.repeat(161) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string serverName',
      [validGrant({ serverName: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty serverName',
      [validGrant({ serverName: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in serverName',
      [validGrant({ serverName: 'suite:files' })],
      'Invalid extension MCP grant.',
    ],
    [
      'serverName exceeding 128 characters',
      [validGrant({ serverName: 's'.repeat(129) })],
      'Invalid extension MCP grant.',
    ],
    [
      'serverName containing double underscore',
      [validGrant({ serverName: 'files__v2' })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string operationName',
      [validGrant({ operationName: 42 })],
      'Invalid extension MCP grant.',
    ],
    [
      'empty operationName',
      [validGrant({ operationName: '' })],
      'Invalid extension MCP grant.',
    ],
    [
      'illegal character in operationName',
      [validGrant({ operationName: 'read:file' })],
      'Invalid extension MCP grant.',
    ],
    [
      'operationName exceeding 128 characters',
      [validGrant({ operationName: 'o'.repeat(129) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string definitionDigest',
      [validGrant({ definitionDigest: ['a'.repeat(64)] })],
      'Invalid extension MCP grant.',
    ],
    [
      'short definitionDigest',
      [validGrant({ definitionDigest: 'a'.repeat(63) })],
      'Invalid extension MCP grant.',
    ],
    [
      'uppercase definitionDigest',
      [validGrant({ definitionDigest: 'A'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-hex definitionDigest',
      [validGrant({ definitionDigest: 'g'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-string inputSchemaDigest',
      [validGrant({ inputSchemaDigest: ['b'.repeat(64)] })],
      'Invalid extension MCP grant.',
    ],
    [
      'short inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'b'.repeat(63) })],
      'Invalid extension MCP grant.',
    ],
    [
      'uppercase inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'B'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'non-hex inputSchemaDigest',
      [validGrant({ inputSchemaDigest: 'z'.repeat(64) })],
      'Invalid extension MCP grant.',
    ],
    [
      'malformed catalogRef',
      [validGrant({ catalogRef: {} })],
      /parent MCP catalog/,
    ],
    [
      'duplicate serverName and operationName pair',
      [
        validGrant({
          configurationId: 'suite:files-1',
          definitionDigest: 'a'.repeat(64),
          inputSchemaDigest: 'b'.repeat(64),
          catalogRef: ref('managed-mcp-catalog', 'catalog-1'),
        }),
        validGrant({
          configurationId: 'suite:files-2',
          definitionDigest: 'e'.repeat(64),
          inputSchemaDigest: 'f'.repeat(64),
          catalogRef: ref('managed-mcp-catalog', 'catalog-2'),
        }),
      ],
      'Invalid extension MCP catalog binding.',
    ],
    [
      'wrong catalogRef kind',
      [validGrant({ catalogRef: ref('managed-input', 'catalog-1') })],
      'Invalid extension MCP catalog binding.',
    ],
    [
      'wrong catalogRef schemaVersion',
      [
        validGrant({
          catalogRef: {
            ...ref('managed-mcp-catalog', 'catalog-1'),
            schemaVersion: 2,
          },
        }),
      ],
      'Invalid extension MCP catalog binding.',
    ],
  ])('rejects invalid mcpGrants: %s', (_label, mcpGrants, expectedMessage) => {
    let thrown: unknown;
    try {
      parsePublicChildExtensionAgent(validDescriptor({ mcpGrants }));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ManagedSessionRecordError);
    if (typeof expectedMessage === 'string') {
      expect((thrown as Error).message).toBe(expectedMessage);
    } else {
      expect((thrown as Error).message).toMatch(expectedMessage);
    }
  });
});
