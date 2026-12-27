/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Content, Part } from '@google/genai';
import type { LlmPreparedRequest } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { hasImagePayloadReferences } from '@qwen-code/qwen-code-core/services/image-payload-references.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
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
import { isBareTextPart } from '@qwen-code/qwen-code-core/utils/typed-prompt.js';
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
}

/** Finds the committed messages that an entry of the chat history repeats. */
export class HostedMessageIndex {
  private readonly byKey = new Map<
    string,
    Pick<ChatRecord, 'uuid' | 'message'>
  >();

  constructor(records: readonly ChatRecord[] = []) {
    for (const { uuid, message } of records) this.set(uuid, message);
  }

  /** Keeps the message as written: the live history may edit shared parts. */
  add({ uuid, message }: ChatRecord): void {
    this.set(uuid, message && JSON.parse(JSON.stringify(message)));
  }

  private set(uuid: string, message: Content | undefined): void {
    const key = messageKey(message?.parts ?? []);
    if (key !== undefined) this.byKey.set(key, { uuid, message });
  }

  /** The messages whose parts, joined in order, are exactly this entry. */
  messageIds(content: Content): string[] | undefined {
    const parts = content.parts ?? [];
    const ids: string[] = [];
    for (let next = 0; next < parts.length; ) {
      const record = this.byKey.get(messageKey(parts.slice(next)) ?? '');
      const own = record?.message?.parts;
      if (
        !own?.length ||
        record!.message!.role !== content.role ||
        !own.every((part, i) => savesTheSame(part, parts[next + i]))
      )
        return undefined;
      ids.push(record!.uuid);
      next += own.length;
    }
    return ids.length ? ids : undefined;
  }
}

/** Thoughts repeat, or are empty, so they do not identify a message. */
function messageKey(parts: Part[]): string | undefined {
  const tool = parts.find((part) => part.functionResponse ?? part.functionCall);
  return tool?.functionResponse
    ? `result ${tool.functionResponse.id}`
    : (tool?.functionCall?.id ??
        parts.find((part) => part.text && !part.thought)?.text);
}

/**
 * Parts of the running Turn carry marks that are never saved. The one on what
 * the person typed (#9455) is an ordinary property, so it is set aside here.
 */
function savesTheSame(part: Part, live: Part | undefined): boolean {
  const other = live && isBareTextPart(live) ? { text: live.text } : live;
  return (
    isDeepStrictEqual(part, other) ||
    JSON.stringify(part) === JSON.stringify(other)
  );
}

/** How far past the last shared entry the next one is looked for. */
const SHARED_ENTRY_WINDOW = 8;

/**
 * The form a prepared request is saved in. Its history repeats the committed
 * messages, so an entry made of them is saved as their IDs. Its contents repeat
 * nearly all of its history, so an entry equal to one of the history is saved
 * as the index of that entry.
 */
function savedPreparedRequest(
  prepared: LlmPreparedRequest,
  messages: HostedMessageIndex,
) {
  const { history, request } = prepared;
  let next = 0;
  const contents = request.contents.map((content): Content | number => {
    const end = Math.min(next + SHARED_ENTRY_WINDOW, history.length);
    for (let index = next; index < end; index++)
      if (isDeepStrictEqual(history[index], content)) {
        next = index + 1;
        return index;
      }
    return content;
  });
  return {
    ...prepared,
    request: { ...request, contents },
    history: history.map((entry) => messages.messageIds(entry) ?? entry),
  };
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
  };
}

export async function publishHostedModelRequest(
  session: ManagedSession,
  request: HostedModelRequest,
  messages = new HostedMessageIndex(),
): Promise<ManagedSessionDurableRef | undefined> {
  const prepared = savedPreparedRequest(request.prepared, messages);
  const requestDigest = createHash('sha256')
    .update(JSON.stringify(prepared))
    .digest('hex');
  const bytes = Buffer.from(
    JSON.stringify({ ...request, prepared, requestDigest }),
  );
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
  onHookBlocked?: (operationId: string) => void,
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
  const { requestDigest, ...saved } = raw as unknown as HostedModelRequest & {
    requestDigest: string;
  };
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
    requestDigest !==
      createHash('sha256').update(JSON.stringify(saved.prepared)).digest('hex')
  )
    throw new Error('Invalid saved model request.');
  const savedHistory: Array<Content | string[]> = saved.prepared.history;
  if (savedHistory.some(Array.isArray)) {
    const messages = new Map(
      (await session.sink.project()).map(({ uuid, message }) => [
        uuid,
        message,
      ]),
    );
    saved.prepared.history = savedHistory.map((entry) => {
      if (!Array.isArray(entry)) return entry;
      const named = entry.map((id) => messages.get(id));
      if (!named.length || named.some((message) => !message?.parts))
        throw new Error('Saved model request names a missing message.');
      return {
        role: named[0]!.role,
        parts: named.flatMap((message) => message!.parts!),
      };
    });
  }
  const savedContents: Array<Content | number> =
    saved.prepared.request.contents;
  saved.prepared.request.contents = savedContents.map((content) =>
    typeof content === 'number' ? saved.prepared.history[content]! : content,
  );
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
  // A Hook created after it may have seen the reply; hosted-hook-session.ts
  // commit() passes the bare record id as commandId (copied to
  // payload.operationId) on creation and `${id}:${previous.revision + 1}` on
  // later revisions, so only the creating event resolves via extensionRecord().
  if (!allowCommittedOutput) {
    const after = events.filter(
      (event) => event.sequence > saved.throughSequence,
    );
    if (
      after.some(
        (event) =>
          (event.kind === 'message.committed' &&
            event.payload['role'] === 'assistant') ||
          event.kind === 'tool.intent',
      )
    )
      return undefined;
    const hook = after.find(
      (event) =>
        event.kind === 'domain.committed' &&
        event.payload['domain'] === 'hook_execution' &&
        session.authority.extensionRecord(
          'hook_execution',
          event.payload['operationId'] as string,
        ) !== undefined,
    );
    if (hook) {
      onHookBlocked?.(hook.payload['operationId'] as string);
      return undefined;
    }
  }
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
  onHookBlocked?: (operationId: string) => void,
): Promise<HostedModelRequest | undefined> {
  return readHostedModelRequest(session, promptId, false, onHookBlocked);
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
