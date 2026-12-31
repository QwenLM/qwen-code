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
const envelope = {
  sourcePromptId: 'turn-1',
  targetWorkspaceId: 'workspace-2',
  name: null,
  prompt: 'audit the module',
};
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
  it('round-trips with and without a name', () => {
    for (const name of [null, 'Audit']) {
      expect(
        decodeDelegationLaunchEnvelope(
          encodeDelegationLaunchEnvelope({ ...envelope, name }),
        ),
      ).toEqual({ ...envelope, name });
    }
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
    { ...envelope, schemaVersion: 2 },
    { ...envelope, schemaVersion: 1, extra: true },
    { ...envelope, schemaVersion: 1, name: 7 },
    { ...envelope, schemaVersion: 1, prompt: null },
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
