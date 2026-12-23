/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { hasImagePayloadReferences } from '@qwen-code/qwen-code-core/services/image-payload-references.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  HOSTED_MODEL_REQUEST_BYTES,
  hostedRecoveryReferences,
  parseHostedRecoveryResource,
} from '@qwen-code/qwen-code-core/managed-runtime/hosted-recovery-records.js';
import {
  assertManagedSessionDurableRef,
  assertManagedSessionStableId,
  type ManagedSessionDurableRef,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { parseHostedInput, readHostedInputBlocks } from './hosted-input.js';
import { parseHostedWorkflowLaunchBlock } from './hosted-workflow-turn.js';

/** Replacement hosts that may start one Turn before it is refused. */
const MAX_FIRST_START_HOSTS = 3;

export interface HostedModelRequest {
  v: 1;
  sessionKey: ManagedSession['authority']['sessionHeader']['sessionKey'];
  promptId: string;
  definitionRef: ManagedSessionDurableRef;
  rootSnapshotRef: ManagedSessionDurableRef;
  sourceActivation: ManagedSession['activation'];
  sourceBootId: string;
  sourceEventEpoch: string;
  messageId: string;
  round: number;
  throughSequence: number;
  pendingToolResults: boolean;
  workspaceContext: string | null;
  prepared: LlmPreparedRequest;
  requestDigest: string;
}

export function createHostedModelRequest(
  session: ManagedSession,
  promptId: string,
  prepared: LlmPreparedRequest,
  round: number,
  pendingToolResults: boolean,
  workspaceContext: string | undefined,
  owner: { bootId: string; eventEpoch: string },
): HostedModelRequest {
  const header = session.authority.sessionHeader;
  return {
    v: 1,
    sessionKey: header.sessionKey,
    promptId,
    definitionRef: header.definitionRef,
    rootSnapshotRef: header.rootSnapshotRef,
    sourceActivation: session.activation,
    sourceBootId: owner.bootId,
    sourceEventEpoch: owner.eventEpoch,
    messageId: randomUUID(),
    round,
    throughSequence: session.authority.committedSequence,
    pendingToolResults,
    workspaceContext: workspaceContext ?? null,
    prepared,
    requestDigest: createHash('sha256')
      .update(JSON.stringify(prepared))
      .digest('hex'),
  };
}

export async function publishHostedModelRequest(
  session: ManagedSession,
  request: HostedModelRequest,
): Promise<ManagedSessionDurableRef | undefined> {
  const bytes = Buffer.from(JSON.stringify(request));
  if (bytes.length > HOSTED_MODEL_REQUEST_BYTES) return undefined;
  return session.resources.publish(
    'hosted-model-request',
    bytes,
    undefined,
    hostedRecoveryReferences(request),
  );
}

async function readHostedModelRequest(
  session: ManagedSession,
  promptId: string,
  allowCommittedOutput: boolean,
): Promise<HostedModelRequest | undefined> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const attempt = [...events]
    .reverse()
    .find(
      (event) =>
        event.kind === 'model.attempt' &&
        typeof event.payload['attemptId'] === 'string' &&
        event.payload['attemptId'].startsWith(`${promptId}:main:`),
    );
  if (!attempt || !attempt.payload['recoveryRef']) return undefined;
  const ref = assertManagedSessionDurableRef(
    attempt.payload['recoveryRef'],
    'model recovery request',
  );
  if (ref.kind !== 'hosted-model-request' || ref.schemaVersion !== 1)
    throw new Error('Invalid model request reference.');
  const raw = parseHostedRecoveryResource(
    await session.resources.read(ref),
    session.authority.sessionHeader.sessionKey,
    ref.kind,
  );
  if (raw['promptId'] !== promptId) return undefined;
  const saved = raw as unknown as HostedModelRequest;
  if (
    Object.keys(raw).length !== 15 ||
    !isDeepStrictEqual(
      saved.definitionRef,
      session.authority.sessionHeader.definitionRef,
    ) ||
    !isDeepStrictEqual(
      saved.rootSnapshotRef,
      session.authority.sessionHeader.rootSnapshotRef,
    ) ||
    !Number.isSafeInteger(saved.round) ||
    saved.round < 0 ||
    !Number.isSafeInteger(saved.throughSequence) ||
    saved.throughSequence < 1 ||
    saved.throughSequence >= attempt.sequence ||
    typeof saved.pendingToolResults !== 'boolean' ||
    !(
      saved.workspaceContext === null ||
      typeof saved.workspaceContext === 'string'
    ) ||
    !saved.sourceActivation ||
    Object.keys(saved.sourceActivation).length !== 2 ||
    !Number.isSafeInteger(saved.sourceActivation.epoch) ||
    saved.sourceActivation.epoch < 1 ||
    !saved.prepared ||
    Object.keys(saved.prepared).length !==
      6 +
        (Object.hasOwn(saved.prepared, 'allowPersistentRetry') ? 1 : 0) +
        (Object.hasOwn(saved.prepared, 'contextPrefixLength') ? 1 : 0) ||
    (Object.hasOwn(saved.prepared, 'contextPrefixLength') &&
      (!Number.isSafeInteger(saved.prepared.contextPrefixLength) ||
        saved.prepared.contextPrefixLength! < 0 ||
        saved.prepared.contextPrefixLength! > 5 ||
        saved.prepared.contextPrefixLength! >
          saved.prepared.history?.length)) ||
    (Object.hasOwn(saved.prepared, 'allowPersistentRetry') &&
      typeof saved.prepared.allowPersistentRetry !== 'boolean') ||
    !Array.isArray(saved.prepared.history) ||
    !Array.isArray(saved.prepared.completedToolCallIds) ||
    !Array.isArray(saved.prepared.request?.contents) ||
    Object.keys(saved.prepared.request).length !== 3 ||
    !saved.prepared.request.config ||
    typeof saved.prepared.request.config !== 'object' ||
    Array.isArray(saved.prepared.request.config) ||
    ['abortSignal', 'httpOptions', 'apiKey', 'headers', 'authorization'].some(
      (field) => Object.hasOwn(saved.prepared.request.config, field),
    ) ||
    typeof saved.prepared.request.model !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(saved.prepared.providerPin) ||
    !Number.isSafeInteger(saved.prepared.promptTokensForClamp) ||
    saved.prepared.promptTokensForClamp < 0 ||
    saved.requestDigest !==
      createHash('sha256').update(JSON.stringify(saved.prepared)).digest('hex')
  )
    throw new Error('Invalid saved model request.');
  for (const id of [
    saved.messageId,
    saved.sourceBootId,
    saved.sourceEventEpoch,
    saved.sourceActivation.activationId,
    saved.prepared.routeSelector,
  ])
    assertManagedSessionStableId(id, 'saved model identity');
  if (
    !/^[^:]+:.+$/u.test(saved.prepared.routeSelector) ||
    new Set(saved.prepared.completedToolCallIds).size !==
      saved.prepared.completedToolCallIds.length
  )
    throw new Error('Invalid saved model route or completed calls.');
  for (const id of saved.prepared.completedToolCallIds)
    assertManagedSessionStableId(id, 'completed call');
  for (const content of [
    ...saved.prepared.history,
    ...saved.prepared.request.contents,
  ])
    if (
      !content ||
      !['user', 'model'].includes(content.role ?? '') ||
      !Array.isArray(content.parts) ||
      content.parts.some(
        (part) => !part || typeof part !== 'object' || Array.isArray(part),
      )
    )
      throw new Error('Invalid saved model content.');
  const started = events.find(
    (event) =>
      event.kind === 'model.attempt' &&
      event.payload['attemptId'] === attempt.payload['attemptId'] &&
      event.payload['state'] === 'started',
  );
  if (
    started?.subject?.type !== 'activation' ||
    started.subject.activationId !== saved.sourceActivation.activationId ||
    started.subject.epoch !== saved.sourceActivation.epoch
  )
    throw new Error('Saved model source differs from original attempt.');
  // Any committed output after this request belongs to a different recovery path.
  if (
    !allowCommittedOutput &&
    events.some(
      (event) =>
        event.sequence > saved.throughSequence &&
        ((event.kind === 'message.committed' &&
          event.payload['role'] === 'assistant') ||
          event.kind === 'tool.intent'),
    )
  )
    return undefined;
  const verdict = await session.authority.harnessRunAuthorization();
  if (
    verdict.status !== 'runnable' ||
    verdict.checkpoint.approval ||
    !(verdict.checkpoint.tools?.items ?? []).every(
      (item) => item.state === 'settled',
    ) ||
    ![
      'before_model',
      'model_output_committed',
      'results_ready',
      'turn_settled',
    ].includes(verdict.checkpoint.continuation.phase)
  )
    return undefined;
  if (
    !allowCommittedOutput &&
    hasImagePayloadReferences(saved.prepared.history)
  )
    return undefined;
  return saved;
}

export async function findHostedModelRequest(
  session: ManagedSession,
  promptId: string,
): Promise<HostedModelRequest | undefined> {
  return readHostedModelRequest(session, promptId, false);
}

/**
 * The prompt text of a Turn that the journal proves got no further than its
 * own input record, so that a replacement host can start it again. This holds
 * only while every step before the first model attempt commits an event before
 * it takes effect or can be repeated: keep the step table in
 * docs/design/2026-12-22-hosted-first-model-start-recovery.md true.
 */
export async function findHostedUnstartedPrompt(
  session: ManagedSession,
  promptId: string,
): Promise<string | undefined> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const accepted = events.findLastIndex(
    (event) =>
      event.kind === 'input.accepted' &&
      event.payload['inputId'] === promptId &&
      event.payload['source'] === 'hosted-harness',
  );
  if (accepted < 0) return;
  const hosts = new Set<unknown>();
  let inputRecords = 0;
  for (const { kind, payload } of events.slice(accepted + 1)) {
    if (kind === 'activation.changed') {
      // One host may activate twice: a claim's passive load, then the drive.
      hosts.add(payload['workerId']);
    } else if (kind === 'message.committed' && payload['role'] === 'user') {
      inputRecords += 1;
    } else if (kind !== 'wake.requested' && kind !== 'checkpoint.committed') {
      return;
    }
  }
  // A second user record is a queued message the lost host already took in.
  if (inputRecords > 1 || hosts.size > MAX_FIRST_START_HOSTS) return;
  const authorization = await session.authority.harnessRunAuthorization();
  if (
    authorization.status !== 'initial' &&
    (authorization.status !== 'runnable' ||
      authorization.checkpoint.identity.turnId === promptId)
  )
    return;
  const blocks = await readHostedInputBlocks(
    session,
    events[accepted].payload['contentRef'],
  );
  if (Array.isArray(blocks) && parseHostedWorkflowLaunchBlock(blocks[0]))
    return;
  return parseHostedInput(blocks).text;
}

export async function findHostedCommittedModelOutput(
  session: ManagedSession,
  promptId: string,
): Promise<{ promptId: string } | undefined> {
  const events = session.authority.eventsInSequenceRange(
    1,
    session.authority.committedSequence,
  );
  const latestAttempt = events.findLast(
    (event) =>
      event.kind === 'model.attempt' &&
      typeof event.payload['attemptId'] === 'string' &&
      event.payload['attemptId'].startsWith(`${promptId}:main:`),
  );
  if (latestAttempt?.payload['state'] !== 'output_committed') return;
  const saved = latestAttempt.payload['recoveryRef']
    ? await readHostedModelRequest(session, promptId, true)
    : undefined;
  if (latestAttempt.payload['recoveryRef'] && !saved) return;
  const current = (await session.sink.project()).filter(
    (item) => item.daemonPromptId === promptId,
  );
  const last = current.at(-1);
  if (
    last?.type !== 'assistant' ||
    (saved && last.uuid !== saved.messageId) ||
    !last.message?.parts?.length ||
    last.message.parts.some((part) => part.functionCall)
  )
    return;
  const committed = events.findLast(
    (event) =>
      event.kind === 'message.committed' &&
      event.payload['messageId'] === last.uuid,
  );
  if (!committed || committed.sequence <= latestAttempt.sequence) return;
  const verdict = await session.authority.harnessRunAuthorization();
  if (
    verdict.status !== 'runnable' ||
    verdict.checkpoint.approval ||
    ![
      'before_model',
      'model_output_committed',
      'results_ready',
      'turn_settled',
    ].includes(verdict.checkpoint.continuation.phase) ||
    (verdict.checkpoint.tools?.items ?? []).some((item) => !item.consumed)
  )
    return;
  return saved ?? { promptId };
}
