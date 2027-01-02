/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  MANAGED_CHILD_LIMITS,
  childAcceptanceBody,
  childDeliveryBody,
  childSettleCompletedBody,
  childStopRequestedBody,
} from './managed-child-operations.js';
import {
  isChildRunSuccessor,
  isChildRunStart,
  parseChildRun,
  type SessionDelegationRun,
} from './managed-child-run-record.js';
import {
  decodeDelegationLaunchEnvelope,
  delegationAttachBody,
  delegationDispatchBody,
  delegationEndBody,
  delegationLaunchBody,
  encodeDelegationLaunchEnvelope,
} from './managed-session-delegation-operations.js';
import {
  ManagedSessionRecordError,
  assertManagedSessionDurableRef,
} from './managed-session-records.js';

const ref = (kind: string, digit: string) =>
  assertManagedSessionDurableRef(
    {
      kind,
      resourceId: `res-${digit}`,
      schemaVersion: 1,
      byteLength: 10,
      digest: digit.repeat(64),
    },
    kind,
  );
const wire = {
  schemaVersion: 1,
  sourcePromptId: 'turn-1',
  targetWorkspaceId: 'workspace-2',
  name: null,
  prompt: 'audit the module',
};
const { schemaVersion, ...fields } = wire;
const envelope = { ...fields, targetSessionId: null };
const target = {
  targetSessionId: '0d7f3c2e-5b6a-4e1f-8a9b-abcdef012345',
  targetTurnId: 'turn-9',
};
const launch = (completion: 'tool' | 'sent' = 'tool') =>
  delegationLaunchBody({
    childRunId: 'delegation-1',
    ownerScopeId: 'scope-1',
    completion,
    targetWorkspaceId: 'workspace-2',
    inputRef: ref('managed-input', 'a'),
  });
const step = (before: SessionDelegationRun, after: SessionDelegationRun) => {
  expect(parseChildRun(after)).toEqual(after);
  expect(isChildRunSuccessor(before, after)).toBe(true);
  return after;
};

describe('delegation launch envelope', () => {
  it('keeps isolated launches closed and unreadable as shared launches', () => {
    const local = { ...envelope, isolation: 'worktree' as const };
    const bytes = encodeDelegationLaunchEnvelope(local);
    expect(JSON.parse(bytes.toString())).toEqual({
      schemaVersion,
      sourcePromptId: 'turn-1',
      targetWorkspaceId: 'workspace-2',
      worktree: { isolation: 'worktree', prompt: 'audit the module' },
    });
    expect(decodeDelegationLaunchEnvelope(bytes)).toEqual(local);
    expect(() =>
      decodeDelegationLaunchEnvelope(
        Buffer.from(JSON.stringify({ ...wire, worktree: {} })),
      ),
    ).toThrow(ManagedSessionRecordError);
    expect(() =>
      encodeDelegationLaunchEnvelope({ ...local, targetSessionId: 'other' }),
    ).toThrow(ManagedSessionRecordError);
  });

  it('round-trips stacked worktree baseSessionId and dependsOnSessionIds and rejects invalid shapes', () => {
    const stacked = {
      ...envelope,
      isolation: 'worktree' as const,
      baseSessionId: 'session-a',
      dependsOnSessionIds: ['session-b', 'session-a'],
    };
    const bytes = encodeDelegationLaunchEnvelope(stacked);
    expect(JSON.parse(bytes.toString())).toEqual({
      schemaVersion,
      sourcePromptId: 'turn-1',
      targetWorkspaceId: 'workspace-2',
      worktree: {
        isolation: 'worktree',
        prompt: 'audit the module',
        baseSessionId: 'session-a',
        dependsOnSessionIds: ['session-b', 'session-a'],
      },
    });
    expect(decodeDelegationLaunchEnvelope(bytes)).toEqual(stacked);
    const depsOnly = {
      ...envelope,
      isolation: 'worktree' as const,
      dependsOnSessionIds: ['session-a', 'session-a'],
    };
    expect(
      decodeDelegationLaunchEnvelope(encodeDelegationLaunchEnvelope(depsOnly)),
    ).toEqual(depsOnly);
    const sixteen = Array.from({ length: 16 }, (_, i) => `session-${i}`);
    expect(
      decodeDelegationLaunchEnvelope(
        encodeDelegationLaunchEnvelope({
          ...envelope,
          isolation: 'worktree',
          baseSessionId: 'session-0',
          dependsOnSessionIds: sixteen,
        }),
      ).dependsOnSessionIds,
    ).toEqual(sixteen);
    for (const invalid of [
      { ...envelope, baseSessionId: 'session-a' },
      { ...envelope, dependsOnSessionIds: ['session-a'] },
      { ...envelope, isolation: 'worktree' as const, baseSessionId: '' },
      { ...envelope, isolation: 'worktree' as const, baseSessionId: ' a' },
      { ...envelope, isolation: 'worktree' as const, baseSessionId: 'a\nb' },
      {
        ...envelope,
        isolation: 'worktree' as const,
        baseSessionId: 'x'.repeat(257),
      },
      {
        ...envelope,
        isolation: 'worktree' as const,
        dependsOnSessionIds: [],
      },
      {
        ...envelope,
        isolation: 'worktree' as const,
        dependsOnSessionIds: Array.from({ length: 17 }, () => 'session-a'),
      },
      {
        ...envelope,
        isolation: 'worktree' as const,
        baseSessionId: 'session-extra',
        dependsOnSessionIds: sixteen,
      },
    ]) {
      expect(() => encodeDelegationLaunchEnvelope(invalid)).toThrow(
        ManagedSessionRecordError,
      );
    }
    for (const worktree of [
      { isolation: 'worktree', prompt: 'x', baseRef: 'main' },
      { isolation: 'worktree', prompt: 'x', baseSessionId: null },
      { isolation: 'worktree', prompt: 'x', dependsOnSessionIds: null },
      { isolation: 'worktree', prompt: 'x', dependsOnSessionIds: [] },
      { isolation: 'worktree', prompt: 'x', dependsOnSessionIds: 'session-a' },
      {
        isolation: 'worktree',
        prompt: 'x',
        baseSessionId: 'session-extra',
        dependsOnSessionIds: sixteen,
      },
    ]) {
      expect(() =>
        decodeDelegationLaunchEnvelope(
          Buffer.from(
            JSON.stringify({
              schemaVersion,
              sourcePromptId: 'turn-1',
              targetWorkspaceId: 'workspace-2',
              worktree,
            }),
          ),
        ),
      ).toThrow('Invalid delegation launch envelope.');
    }
  });

  it('round-trips with and without a name', () => {
    for (const name of [null, 'Audit']) {
      expect(
        decodeDelegationLaunchEnvelope(
          encodeDelegationLaunchEnvelope({ ...envelope, name }),
        ),
      ).toEqual({ ...envelope, name });
    }
  });

  it('keeps the prompt of a follow-up where only a server that knows it looks', () => {
    const followUp = { ...envelope, targetSessionId: 'session-9' };
    const bytes = encodeDelegationLaunchEnvelope(followUp);
    expect(JSON.parse(bytes.toString('utf8'))).toEqual({
      schemaVersion,
      sourcePromptId: 'turn-1',
      targetWorkspaceId: 'workspace-2',
      followUp: { targetSessionId: 'session-9', prompt: 'audit the module' },
    });
    expect(decodeDelegationLaunchEnvelope(bytes)).toEqual(followUp);
  });

  it('refuses an envelope beyond the shared launch bound', () => {
    expect(() =>
      encodeDelegationLaunchEnvelope({
        ...envelope,
        prompt: 'x'.repeat(MANAGED_CHILD_LIMITS.maxEnvelopeBytes),
      }),
    ).toThrow('Delegation launch envelope exceeds 32768 bytes.');
  });

  it.each([
    { ...wire, schemaVersion: 2 },
    { ...wire, extra: true },
    { ...wire, name: 7 },
    { ...wire, prompt: null },
    { ...wire, targetSessionId: 'session-9' },
    { ...wire, followUp: { targetSessionId: 'session-9', prompt: 'x' } },
    ...[
      null,
      'session-9',
      { prompt: 'x' },
      { targetSessionId: null, prompt: 'x' },
      { targetSessionId: 'session-9', prompt: 7 },
      { targetSessionId: 'session-9', prompt: 'x', name: 'Audit' },
    ].map((followUp) => ({
      schemaVersion,
      sourcePromptId: 'turn-1',
      targetWorkspaceId: 'workspace-2',
      followUp,
    })),
  ])('refuses a body that is not the closed shape (%#)', (body) => {
    expect(() =>
      decodeDelegationLaunchEnvelope(Buffer.from(JSON.stringify(body))),
    ).toThrow('Invalid delegation launch envelope.');
  });

  it.each(['{', 'null', '7', '[]'])('refuses unreadable bytes (%s)', (text) => {
    expect(() => decodeDelegationLaunchEnvelope(Buffer.from(text))).toThrow(
      new ManagedSessionRecordError('Invalid delegation launch envelope.'),
    );
  });
});

describe('delegation record steps', () => {
  it('walks from the intent to a consumed result', () => {
    const intent = launch();
    expect(isChildRunStart(intent)).toBe(true);
    const dispatched = step(intent, delegationDispatchBody(intent));
    const running = step(dispatched, delegationAttachBody(dispatched, target));
    const resultRef = ref('managed-child-result', 'b');
    const terminalReceiptRef = ref('managed-runtime-receipt', 'c');
    const settled = step(
      running,
      childSettleCompletedBody(running, { resultRef, terminalReceiptRef }),
    );
    expect(
      childAcceptanceBody(settled, {
        contentRef: resultRef,
        terminalReceiptRef,
      }),
    ).toMatchObject({
      childRunId: 'delegation-1',
      parentExecutionCallId: 'delegation-1',
    });
    const accepted = step(settled, childDeliveryBody(settled, 'accepted'));
    step(accepted, childDeliveryBody(accepted, 'consumed'));
  });

  it('ends a refused delegation as one that never started', () => {
    const dispatched = delegationDispatchBody(launch('sent'));
    expect(
      step(
        dispatched,
        delegationEndBody(dispatched, {
          stopReason: 'target_refused',
          reason: null,
          started: false,
        }),
      ),
    ).toMatchObject({
      stopReason: 'target_refused',
      targetSessionId: null,
      run: {
        state: 'failed',
        execution: 'not_started_proven',
        delivery: { state: 'cancelled' },
      },
    });
  });

  it.each([
    ['target_failed', null, 'failed'],
    ['quota_exceeded', 'byte_limit', 'failed'],
    ['stop_requested', null, 'cancelled'],
  ] as const)(
    'ends a started delegation as %s',
    (stopReason, reason, state) => {
      const running = delegationAttachBody(
        delegationDispatchBody(launch()),
        target,
      );
      expect(
        step(
          running,
          delegationEndBody(running, { stopReason, reason, started: true }),
        ),
      ).toMatchObject({ ...target, stopReason, run: { state, reason } });
    },
  );

  it('cancels a delegation whose target never started', () => {
    const dispatched = delegationDispatchBody(launch());
    const stopping = step(dispatched, childStopRequestedBody(dispatched));
    expect(
      step(
        stopping,
        delegationEndBody(stopping, {
          stopReason: 'stop_requested',
          reason: null,
          started: false,
        }),
      ),
    ).toMatchObject({
      stopRequested: true,
      run: { state: 'cancelled', execution: 'not_started_proven' },
    });
  });
});
