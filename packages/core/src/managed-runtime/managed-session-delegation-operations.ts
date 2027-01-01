/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { MAX_SUB_SESSION_DEPENDENCIES } from '@qwen-code/acp-protocol/child/sub-session-limits.js';
import { MANAGED_CHILD_LIMITS } from './managed-child-operations.js';
import type {
  ChildCompletion,
  SessionDelegationRun,
  SessionDelegationStopReason,
} from './managed-child-run-record.js';
import {
  ManagedSessionRecordError,
  type ManagedSessionDurableRef,
} from './managed-session-records.js';

// #22906: the pure construction side of a delegation's own steps. A
// delegation has no lineage, definition or Runtime, so its launch, dispatch,
// attach and endings are not the child Session ones; settling with a result,
// the stop request and the delivery steps are, and managed-child-operations.ts
// builds those for every kind. See
// docs/design/2026-12-29-managed-cross-workspace-delegation.md.

/** What the delegating Session asked for, which the control plane reads. */
export interface DelegationLaunchEnvelope {
  /** The Turn that delegates: the control plane derives who is acting from it. */
  readonly sourcePromptId: string;
  readonly targetWorkspaceId: string;
  /** The existing Session to continue; null starts a new one. */
  readonly targetSessionId: string | null;
  /** The new Session's title, if the call gave one. */
  readonly name: string | null;
  readonly prompt: string;
  readonly isolation?: 'worktree';
  readonly baseSessionId?: string;
  readonly dependsOnSessionIds?: readonly string[];
}

export const MAX_WORKTREE_DELEGATION_DEPENDENCIES =
  MAX_SUB_SESSION_DEPENDENCIES;
export const MAX_WORKTREE_DELEGATION_ID_LENGTH = 256;

const ENVELOPE_KEYS =
  'name,prompt,schemaVersion,sourcePromptId,targetWorkspaceId';
const FOLLOW_UP_ENVELOPE_KEYS =
  'followUp,schemaVersion,sourcePromptId,targetWorkspaceId';
const FOLLOW_UP_KEYS = 'prompt,targetSessionId';
const WORKTREE_KEYS = new Set([
  'isolation',
  'prompt',
  'baseSessionId',
  'dependsOnSessionIds',
]);

const keysOf = (value: object): string => Object.keys(value).sort().join(',');

export function isValidDelegationReferenceId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_WORKTREE_DELEGATION_ID_LENGTH &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
  );
}

/** Validates the closed worktree base/dependency projection and returns the
 * deduplicated dependency list (including `baseSessionId`), or `undefined`. */
export function validWorktreeDelegationReferences(
  fields: Readonly<Record<string, unknown>>,
  forbiddenSessionId?: string,
): readonly string[] | undefined {
  const hasBase = Object.hasOwn(fields, 'baseSessionId');
  const hasDeps = Object.hasOwn(fields, 'dependsOnSessionIds');
  const baseSessionId = fields['baseSessionId'];
  const dependsOn = fields['dependsOnSessionIds'];
  if (
    hasBase &&
    (!isValidDelegationReferenceId(baseSessionId) ||
      baseSessionId === forbiddenSessionId)
  ) {
    return undefined;
  }
  const merged = new Set<string>();
  if (hasDeps) {
    if (
      !Array.isArray(dependsOn) ||
      dependsOn.length === 0 ||
      dependsOn.length > MAX_WORKTREE_DELEGATION_DEPENDENCIES
    ) {
      return undefined;
    }
    for (const item of dependsOn) {
      if (!isValidDelegationReferenceId(item) || item === forbiddenSessionId) {
        return undefined;
      }
      merged.add(item);
    }
  }
  if (hasBase) merged.add(baseSessionId as string);
  if (merged.size > MAX_WORKTREE_DELEGATION_DEPENDENCIES) return undefined;
  return [...merged];
}

/** Encodes the envelope; one beyond the launch bound is refused. */
export function encodeDelegationLaunchEnvelope(
  envelope: DelegationLaunchEnvelope,
): Buffer {
  const {
    targetSessionId,
    name,
    prompt,
    isolation,
    baseSessionId,
    dependsOnSessionIds,
  } = envelope;
  const hasStackFields =
    baseSessionId !== undefined || dependsOnSessionIds !== undefined;
  if (
    (isolation === undefined && hasStackFields) ||
    (isolation !== undefined &&
      (isolation !== 'worktree' ||
        targetSessionId !== null ||
        name !== null ||
        !prompt.trim() ||
        validWorktreeDelegationReferences({
          ...(baseSessionId !== undefined ? { baseSessionId } : {}),
          ...(dependsOnSessionIds !== undefined ? { dependsOnSessionIds } : {}),
        }) === undefined))
  ) {
    throw new ManagedSessionRecordError('Invalid worktree delegation.');
  }
  const bytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      sourcePromptId: envelope.sourcePromptId,
      targetWorkspaceId: envelope.targetWorkspaceId,
      // A server that knows no follow-ups must fail on one for want of a
      // prompt; beside a prompt it would miss the Session and create a new one.
      ...(isolation === 'worktree'
        ? {
            worktree: {
              isolation,
              prompt,
              ...(baseSessionId !== undefined ? { baseSessionId } : {}),
              ...(dependsOnSessionIds !== undefined
                ? { dependsOnSessionIds: [...dependsOnSessionIds] }
                : {}),
            },
          }
        : targetSessionId === null
          ? { name, prompt }
          : { followUp: { targetSessionId, prompt } }),
    }),
    'utf8',
  );
  if (bytes.byteLength > MANAGED_CHILD_LIMITS.maxEnvelopeBytes) {
    throw new ManagedSessionRecordError(
      `Delegation launch envelope exceeds ${MANAGED_CHILD_LIMITS.maxEnvelopeBytes} bytes.`,
    );
  }
  return bytes;
}

export function decodeDelegationLaunchEnvelope(
  bytes: Buffer,
): DelegationLaunchEnvelope {
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(bytes.toString('utf8')) ?? {};
  } catch {
    value = {};
  }
  const { sourcePromptId, targetWorkspaceId, followUp } = value;
  const rawTree = value['worktree'];
  const tree =
    rawTree && typeof rawTree === 'object' && !Array.isArray(rawTree)
      ? (rawTree as Record<string, unknown>)
      : undefined;
  if (
    keysOf(value) ===
      'schemaVersion,sourcePromptId,targetWorkspaceId,worktree' &&
    value['schemaVersion'] === 1 &&
    typeof sourcePromptId === 'string' &&
    typeof targetWorkspaceId === 'string' &&
    tree !== undefined &&
    tree['isolation'] === 'worktree' &&
    Object.keys(tree).every((key) => WORKTREE_KEYS.has(key)) &&
    typeof tree['prompt'] === 'string' &&
    tree['prompt'].trim() &&
    validWorktreeDelegationReferences(tree) !== undefined
  ) {
    const baseSessionId = Object.hasOwn(tree, 'baseSessionId')
      ? (tree['baseSessionId'] as string)
      : undefined;
    const dependsOnSessionIds = Object.hasOwn(tree, 'dependsOnSessionIds')
      ? Object.freeze([...(tree['dependsOnSessionIds'] as string[])])
      : undefined;
    return Object.freeze({
      sourcePromptId,
      targetWorkspaceId,
      targetSessionId: null,
      name: null,
      isolation: 'worktree' as const,
      prompt: tree['prompt'],
      ...(baseSessionId !== undefined ? { baseSessionId } : {}),
      ...(dependsOnSessionIds !== undefined ? { dependsOnSessionIds } : {}),
    });
  }
  const continues =
    keysOf(value) === FOLLOW_UP_ENVELOPE_KEYS &&
    keysOf(followUp ?? {}) === FOLLOW_UP_KEYS;
  const {
    targetSessionId = null,
    name = null,
    prompt,
  } = (continues ? followUp : value) as Record<string, unknown>;
  if (
    (!continues && keysOf(value) !== ENVELOPE_KEYS) ||
    value['schemaVersion'] !== 1 ||
    typeof sourcePromptId !== 'string' ||
    typeof targetWorkspaceId !== 'string' ||
    typeof prompt !== 'string' ||
    (targetSessionId !== null && typeof targetSessionId !== 'string') ||
    continues !== (targetSessionId !== null) ||
    (name !== null && typeof name !== 'string')
  ) {
    throw new ManagedSessionRecordError('Invalid delegation launch envelope.');
  }
  return Object.freeze({
    sourcePromptId,
    targetWorkspaceId,
    targetSessionId,
    name,
    prompt,
  });
}

/** Revision 1 (`startChildRun`): the launch intent before any side effect. */
export function delegationLaunchBody(params: {
  readonly childRunId: string;
  readonly ownerScopeId: string;
  readonly completion: ChildCompletion;
  readonly targetWorkspaceId: string;
  readonly inputRef: ManagedSessionDurableRef;
}): SessionDelegationRun {
  return Object.freeze({
    kind: 'session_delegation',
    childRunId: params.childRunId,
    ownerScopeId: params.ownerScopeId,
    completion: params.completion,
    targetWorkspaceId: params.targetWorkspaceId,
    inputRef: params.inputRef,
    targetSessionId: null,
    targetTurnId: null,
    resultVersion: 1,
    resultRef: null,
    terminalReceiptRef: null,
    stopReason: null,
    stopRequested: false,
    run: Object.freeze({
      state: 'admitted',
      reason: null,
      definition: null,
      executionCallId: params.childRunId,
      effectId: null,
      dispatchId: null,
      deliveryId: null,
      execution: 'intent',
      runtime: null,
      delivery: Object.freeze({ target: 'session', state: 'planned' }),
    }),
  });
}

/** The control plane is about to be asked, so a target may exist from here. */
export function delegationDispatchBody(
  previous: SessionDelegationRun,
): SessionDelegationRun {
  return Object.freeze({
    ...previous,
    run: Object.freeze({ ...previous.run, execution: 'dispatch_started' }),
  });
}

/** The target Session and its one Turn exist. */
export function delegationAttachBody(
  previous: SessionDelegationRun,
  target: { readonly targetSessionId: string; readonly targetTurnId: string },
): SessionDelegationRun {
  return Object.freeze({
    ...previous,
    targetSessionId: target.targetSessionId,
    targetTurnId: target.targetTurnId,
    run: Object.freeze({
      ...previous.run,
      state: 'running',
      execution: 'running_attached',
    }),
  });
}

/** An ending without a result; `started` says whether a target ever existed. */
export function delegationEndBody(
  previous: SessionDelegationRun,
  params: {
    readonly stopReason: Exclude<SessionDelegationStopReason, 'completed'>;
    readonly reason: SessionDelegationRun['run']['reason'];
    readonly started: boolean;
  },
): SessionDelegationRun {
  const cancelled = params.stopReason === 'stop_requested';
  return Object.freeze({
    ...previous,
    stopReason: params.stopReason,
    stopRequested: previous.stopRequested || cancelled,
    run: Object.freeze({
      ...previous.run,
      state: cancelled ? 'cancelled' : 'failed',
      reason: params.reason,
      execution: params.started ? 'settled' : 'not_started_proven',
      delivery: Object.freeze({ target: 'session', state: 'cancelled' }),
    }),
  });
}
