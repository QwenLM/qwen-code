/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { isDeepStrictEqual } from 'node:util';
import { getSummaryTurns } from './chat-summary-state.js';
import { isTurnResultRecordPayload } from './chat-record-validators.js';
import type {
  BackgroundNotificationDeliveryRecordPayload,
  ChatCompressionRecordPayload,
  ChatRecord,
  ChatRecordingService,
  GoalTurnEndRecordPayload,
  MicrocompactionRecordPayload,
  NotificationRecordPayload,
  SessionSourceRecordPayload,
  SlashCommandRecordPayload,
  TurnResultRecordPayload,
  UserPromptRecordPayload,
} from './chatRecordingService.js';
import type { PersistedTranscriptIndex } from './session-transcript-index-cache.js';
import {
  appendPartsBeforePromptContext,
  restoreUserPromptSubmitContextReceipt,
} from '../hooks/user-prompt-submit-context.js';
import {
  getFunctionResponseParts,
  isInternalCodeModeToolResult,
} from '../utils/transcript-records.js';
import {
  appendAutoMemorySnapshot,
  AUTO_MEMORY_SNAPSHOT_METADATA,
  findLatestAutoMemorySnapshot,
  restoreMemoryCatalogs,
} from '../memory/request-context.js';
import {
  getStartupContextLength,
  markCompressedHistory,
} from '../core/environmentContext.js';
import {
  appendPermissionContext,
  findLatestPermissionContext,
  PERMISSION_CONTEXT_METADATA,
} from '../core/permission-context.js';
import {
  clearApiHistoryDirectoryContext,
  clearInheritedSideTaskPrompt,
  getApiHistoryPromptId,
  getRejectedShellNotificationIds,
  getShellNotificationId,
  isApiHistoryDirectoryContext,
  markApiHistoryDeliveredNotificationTurn,
  markApiHistoryPrompt,
  markApiHistoryDirectoryContext,
  markInheritedSideTaskPrompt,
  withoutShellNotificationParts,
} from '../utils/api-history-metadata.js';
import { replayMicrocompactionEdits } from './microcompaction/microcompact.js';
import { withoutCompactionTranscriptHint } from './compaction-transcript-hint.js';
import {
  getToolOutputRecovery,
  setToolOutputRecovery,
} from '../tools/tool-output-recovery.js';

export {
  cloneApiHistory,
  getApiHistoryPromptId,
  markApiHistoryPrompt,
} from '../utils/api-history-metadata.js';

const LEGACY_RECORD_REWIND_PREFIX = 'legacy-record:';

export function copyContentContainer(content: Content): Content {
  return {
    ...content,
    ...(content.parts ? { parts: content.parts.map(copyPartContainer) } : {}),
  };
}

function copyPartContainer(part: Part): Part {
  const nested = getFunctionResponseParts(part);
  const copy = nested
    ? {
        ...part,
        functionResponse: {
          ...part.functionResponse,
          parts: nested.map((inner) => ({ ...inner })),
        },
      }
    : { ...part };
  const recovery = getToolOutputRecovery(part);
  if (recovery) {
    setToolOutputRecovery(copy, recovery);
  }
  return copy;
}

export function buildChatCompressionRecordPayload(
  payload: ChatCompressionRecordPayload,
  previous:
    | Pick<
        ChatCompressionRecordPayload,
        'summaryPrefixLength' | 'compressedHistory'
      >
    | undefined,
): ChatCompressionRecordPayload {
  // Own the containers before hook rescue replaces parts on live entries;
  // spread preserves the symbol metadata used to derive prompt identities.
  const compressedHistory = withoutCompactionTranscriptHint(
    payload.compressedHistory,
  ).map((content) => ({
    ...content,
    ...(content.parts ? { parts: [...content.parts] } : {}),
  }));
  const previousPrefix = previous?.summaryPrefixLength ?? 0;
  const summaryPrefixLength =
    payload.summaryPrefixLength ??
    (previous &&
    isDeepStrictEqual(
      compressedHistory.slice(0, previousPrefix),
      previous.compressedHistory.slice(0, previousPrefix),
    )
      ? previousPrefix
      : 0);
  const promptIds = compressedHistory.map(
    (content) => getApiHistoryPromptId(content) ?? null,
  );
  const directoryContextIndices = compressedHistory.flatMap((content, index) =>
    isApiHistoryDirectoryContext(content) ? [index] : [],
  );
  return {
    ...payload,
    compressedHistory,
    contextPrefixLength: getStartupContextLength(compressedHistory, {
      includeCompressed: true,
    }),
    summaryPrefixLength,
    ...(promptIds.some(Boolean) ? { promptIds } : {}),
    ...(directoryContextIndices.length ? { directoryContextIndices } : {}),
  };
}

/** Record-derived rewind keys are not file-checkpoint prompt IDs. */
export function getRecordRewindId(record: ChatRecord): string | undefined {
  if (typeof record.promptId === 'string' && record.promptId.length > 0) {
    return record.promptId;
  }
  return typeof record.uuid === 'string' && record.uuid.length > 0
    ? `${LEGACY_RECORD_REWIND_PREFIX}${record.uuid}`
    : undefined;
}

/**
 * A turn starts at its prompt entry; a tool-loop continuation carries the
 * turn's id but no prompt of its own. A retained model response can also carry
 * its summarized prompt's id, but is not a rewind target.
 */
function isPromptEntry(content: Content): boolean {
  return (
    content.role === 'user' &&
    !content.parts?.some((part) => part.functionResponse)
  );
}

export function isTrailingUserPrompt(
  history: readonly Content[],
  promptId: string,
): boolean {
  const last = history.at(-1);
  return (
    !!last && isPromptEntry(last) && getApiHistoryPromptId(last) === promptId
  );
}

/** A rejected prompt occupies no model entries. On resume the next recorded
 * prompt identifies its cut without persisting a model history offset. */
export function findRewindCutPoint(
  history: readonly Content[],
  promptId: string,
  startIndex: number,
  recorder?: Pick<ChatRecordingService, 'getRejectedPromptSuccessor'>,
  liveCut?: number,
): number {
  const successor = recorder?.getRejectedPromptSuccessor?.(promptId);
  if (liveCut === undefined && successor === undefined) {
    return findApiHistoryPromptIndex(history, promptId, startIndex);
  }
  if (
    history.some(
      (content) =>
        isPromptEntry(content) && getApiHistoryPromptId(content) === promptId,
    )
  ) {
    return findApiHistoryPromptIndex(history, promptId, startIndex);
  }
  if (liveCut !== undefined)
    return liveCut >= startIndex && liveCut <= history.length ? liveCut : -1;
  if (successor === null) return history.length;
  return findApiHistoryPromptIndex(history, successor ?? promptId, startIndex);
}

/** Returns the unique matching prompt entry at or after `startIndex`, or -1. */
export function findApiHistoryPromptIndex(
  history: readonly Content[],
  promptId: string,
  startIndex = 0,
): number {
  let match = -1;
  for (let index = startIndex; index < history.length; index++) {
    const content = history[index]!;
    if (getApiHistoryPromptId(content) !== promptId) continue;
    // A turn cancelled between tool-loop laps pushes its continuation into
    // history stamped with the turn's own id, so two entries carry the mark.
    // Only the prompt entry starts the turn; counting the continuation would
    // turn every such cancellation into a permanent refusal.
    if (!isPromptEntry(content)) continue;
    if (match !== -1) return -1;
    match = index;
  }
  return match;
}

export function getLastApiHistoryPromptId(
  history: readonly Content[],
  trailingSystemNotifications?: number,
): string | undefined {
  const prompt = history
    .slice(0, history.length - (trailingSystemNotifications ?? 0))
    .findLast((content) => {
      const id = getApiHistoryPromptId(content);
      // Callers use this as a transport turn id (Session retry/continue), so
      // it must stay a real prompt id: a record-derived key would also be
      // stamped on the continuation entry, and a duplicate resolves to -1.
      return id !== undefined && !id.startsWith(LEGACY_RECORD_REWIND_PREFIX);
    });
  return prompt && getApiHistoryPromptId(prompt);
}

export function getTurnResultCancellation(
  result: Pick<
    TurnResultRecordPayload,
    'promptId' | 'state' | 'cancelledAt' | 'cancelReason'
  >,
  owned = true,
): { reason: 'user' | 'unknown'; promptId: string } | undefined {
  return result.state === 'cancelled' &&
    typeof result.cancelledAt === 'number' &&
    Number.isFinite(result.cancelledAt)
    ? {
        reason: owned && result.cancelReason === 'user' ? 'user' : 'unknown',
        promptId: result.promptId,
      }
    : undefined;
}

export function getLastApiPromptCancellation(
  history: readonly Content[],
  records: readonly ChatRecord[],
  trailingSystemNotifications?: number,
):
  | { reason: 'user' | 'unknown'; promptId: string; confirmationId?: string }
  | undefined {
  const promptId = getLastApiHistoryPromptId(
    history,
    trailingSystemNotifications,
  );
  const isOwner = (record: ChatRecord) =>
    (record.type === 'user' && record.subtype === undefined) ||
    (record.type === 'system' && record.subtype === 'turn_attempt');
  const isResult = (record: ChatRecord) =>
    record.type === 'system' && record.subtype === 'turn_result';
  const cancellation = (record: ChatRecord | undefined, owned: boolean) => {
    if (!record || !isResult(record)) return undefined;
    const result = record.systemPayload as TurnResultRecordPayload;
    return getTurnResultCancellation(
      {
        ...result,
        promptId:
          typeof result?.promptId === 'string' && result.promptId.length > 0
            ? result.promptId
            : record.uuid,
      },
      owned && isTurnResultRecordPayload(result),
    );
  };
  const latest = records.findLast(
    (record) => isOwner(record) || isResult(record),
  );
  const owner =
    promptId &&
    records.findLast(
      (record) => isOwner(record) && record.promptId === promptId,
    );
  if (!owner) return cancellation(latest, false);
  const results = records
    .slice(records.indexOf(owner) + 1)
    .filter(
      (record) =>
        isResult(record) &&
        (record.promptId === promptId ||
          (record.promptId === undefined &&
            owner.daemonPromptId !== undefined &&
            (record.systemPayload as TurnResultRecordPayload)?.promptId ===
              owner.daemonPromptId)),
    );
  const result = results.findLast((record) => cancellation(record, false));
  if (!result)
    return results.length > 0 ? undefined : cancellation(latest, false);
  const uniqueOwner =
    records.filter(
      (record) =>
        isOwner(record) && record.daemonPromptId === owner.daemonPromptId,
    ).length === 1;
  const owned =
    results.length === 1 && (result.promptId === promptId || uniqueOwner);
  const cancelled = cancellation(result, owned);
  const payload = result.systemPayload;
  if (
    cancelled?.reason === 'unknown' &&
    owned &&
    isTurnResultRecordPayload(payload) &&
    payload.cancelReason === undefined &&
    payload.promptId === owner.daemonPromptId &&
    !records
      .slice(records.indexOf(result) + 1)
      .some((record) => cancellation(record, false)) &&
    uniqueOwner &&
    typeof result.uuid === 'string' &&
    result.uuid.length > 0 &&
    records.filter((record) => record.uuid === result.uuid).length === 1
  ) {
    return { ...cancelled, confirmationId: result.uuid };
  }
  return cancelled;
}

export interface BuildApiHistoryOptions {
  /**
   * Whether to strip thought parts from the history.
   * Thought parts are content parts that have `thought: true`.
   * Keeping thoughts ensures `reasoning_content` from reasoning models
   * (e.g. DeepSeek) is properly passed back in subsequent API calls.
   * @default false
   */
  stripThoughtsFromHistory?: boolean;
}

function stripThoughtsFromContent(content: Content): Content | null {
  if (!content.parts) return content;

  const filteredParts = content.parts.filter((part) => !(part as Part).thought);
  if (filteredParts.length === 0) return null;
  return { ...content, parts: filteredParts };
}

function copyContentForApiHistory(content: Content): Content {
  return {
    ...content,
    parts: content.parts?.map((part) => {
      if ('functionCall' in part && part.functionCall) {
        return {
          ...part,
          functionCall: {
            ...part.functionCall,
            args: part.functionCall.args
              ? { ...part.functionCall.args }
              : part.functionCall.args,
          },
        };
      }
      if ('functionResponse' in part && part.functionResponse) {
        return {
          ...part,
          functionResponse: { ...part.functionResponse },
        };
      }
      return { ...part };
    }),
  };
}

export function isCompletedLocalSlashCommandInput(
  input: ChatRecord | undefined,
  result: ChatRecord,
): boolean {
  const payload = result.systemPayload as SlashCommandRecordPayload | undefined;
  const parts = input?.message?.parts;
  return (
    result.type === 'system' &&
    result.subtype === 'slash_command' &&
    payload?.phase === 'result' &&
    payload.sentToModel !== true &&
    Array.isArray(payload.outputHistoryItems) &&
    payload.outputHistoryItems.length > 0 &&
    payload.outputHistoryItems.every(
      (item) => item?.['type'] === 'assistant',
    ) &&
    input?.type === 'user' &&
    input.subtype === undefined &&
    input.message?.role === 'user' &&
    parts?.length === 1 &&
    typeof parts[0].text === 'string' &&
    Object.keys(parts[0]).length === 1 &&
    parts[0].text === payload.rawCommand
  );
}

function isExternalRecordExcludedFromModelContext(record: ChatRecord): boolean {
  return (
    (record.subtype === 'agent_mention' ||
      record.subtype === 'agent_message') &&
    (record.systemPayload as { includeInModelContext?: unknown } | undefined)
      ?.includeInModelContext === false
  );
}

function appendApiHistoryRecord(
  history: Content[],
  record: ChatRecord,
  completedToolCallIds: ReadonlySet<string>,
): void {
  if (
    !record.message ||
    record.subtype === 'realtime_message' ||
    isExternalRecordExcludedFromModelContext(record)
  ) {
    return;
  }

  const message = copyContentForApiHistory(record.message);
  if (record.type === 'user' && !record.subtype) {
    markApiHistoryPrompt(message, getRecordRewindId(record));
    const payload = record.systemPayload as UserPromptRecordPayload | undefined;
    // Only the injector records per-turn hookContext provenance, so a
    // trailing tagged part matching it is injector-owned: restore the
    // receipt the JSON transcript could not carry.
    if (typeof payload?.hookContext === 'string' && payload.hookContext) {
      restoreUserPromptSubmitContextReceipt(message, payload.hookContext);
    }
  }
  // Session multi-agent records (`agent_mention` / `agent_message`) need no
  // branch: their `message` is the enveloped model text, pushed below as its
  // own user entry. This is the resume half of the contract; the live half is
  // `Session.pendingExternalAgentContext`, which only exists in memory, so
  // the two never double up.
  if (record.subtype === 'mid_turn_user_message') {
    const previous = history.at(-1);
    if (
      previous?.role === 'user' &&
      !previous.parts?.some(
        (part) =>
          part.functionResponse?.id !== undefined &&
          completedToolCallIds.has(part.functionResponse.id),
      )
    ) {
      previous.parts = [...(previous.parts ?? []), ...(message.parts ?? [])];
      clearApiHistoryDirectoryContext(previous);
      if (!record.forkedFrom) clearInheritedSideTaskPrompt(previous);
      return;
    }
  }

  history.push(message);
}

function hasUniqueToolResult(history: Content[], toolCallId: unknown): boolean {
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return false;
  let calls = 0;
  let results = 0;
  for (const content of history) {
    for (const part of content.parts ?? []) {
      if (part.functionCall?.id === toolCallId) calls += 1;
      if (part.functionResponse?.id === toolCallId) results += 1;
    }
  }
  return calls === 1 && results === 1;
}

/**
 * Whether `record` is one the recorder stamped as a system-injected background
 * notification rather than user input — AND that is a cold copy persisted
 * before any turn ran, rather than a turn's own user entry.
 *
 * `createNotificationRecord` (chatRecordingService.ts) is the only producer of
 * `subtype: 'notification'` and it always pairs it with `provenance: 'system'`.
 * Both are required so a legacy or hand-written transcript cannot claim the
 * recovery trim on one half of the stamp, and so a real user prompt that
 * happens to LOOK like an envelope (its `provenance` is `'real_user'`) can
 * never be mistaken for one — which is exactly what shape alone cannot rule
 * out. `'cron'` is deliberately excluded: `recordCronPrompt` reuses the same
 * `provenance` but carries a user-authored prompt, and the shape predicate
 * this signal refines never trimmed those.
 *
 * `deliveredTurn` is excluded for the opposite reason: `client.ts` stamps it
 * on the user entry of a notification turn its send path admitted, so a
 * stamped-but-unanswered entry (the turn failed mid-stream before any
 * `functionCall`, leaving the bare-envelope entry as the tail) must stay
 * classifiable as the `interrupted_prompt` it is, not be trimmed like a cold
 * record the daemon persisted before the turn ran. The stamp is the only
 * reliable separator between the two — the shapes are identical and
 * `backgroundTurn` vanishes on the `channelTask` admission branch. Pre-stamp
 * transcripts simply keep the old behaviour: their delivered records are
 * unmarked, so they read as cold. The stamp marks admission rather than model
 * acceptance, so a turn one of that path's pre-send refusal gates returned on
 * is stamped too and is excluded here all the same — an accepted false
 * positive, quantified on `ChatRecord.deliveredTurn`.
 */
function isSystemNotificationRecord(record: ChatRecord): boolean {
  return (
    record.provenance === 'system' &&
    record.subtype === 'notification' &&
    record.deliveredTurn !== true
  );
}

function isLegacyShellNotification(record: ChatRecord): boolean {
  const payload = record.systemPayload as NotificationRecordPayload | undefined;
  const parts = record.message?.parts;
  // Earlier one-shot runs could write inline Shell notices without a prompt ID or task metadata.
  return (
    !payload?.backgroundTask &&
    parts?.length === 1 &&
    getShellNotificationId(parts[0]) === undefined &&
    /^<task-notification>\n<task-id>bg_[\da-f]{8}<\/task-id>\n<kind>shell<\/kind>\n/.test(
      parts[0]?.text ?? '',
    )
  );
}

export function getBackgroundNotificationReplayTaskId(
  record: ChatRecord,
): string | undefined {
  const taskId =
    record.type === 'system' &&
    record.subtype === 'background_notification_delivery'
      ? (record.systemPayload as BackgroundNotificationDeliveryRecordPayload)
          ?.taskId
      : record.type === 'user' &&
          record.subtype === 'notification' &&
          record.notificationAwaitingDelivery
        ? (record.systemPayload as NotificationRecordPayload)?.backgroundTask
            ?.taskId
        : undefined;
  return typeof taskId === 'string' && taskId ? taskId : undefined;
}

export function selectApiHistoryRecordUuids({
  runtimeUuids,
  byUuid,
}: Pick<PersistedTranscriptIndex, 'runtimeUuids' | 'byUuid'>): {
  modelSet: Set<string>;
  compressionPosition: number;
} {
  const modelSet = new Set<string>();
  let compressionPosition = -1;
  for (let position = 0; position < runtimeUuids.length; position++) {
    if (byUuid.get(runtimeUuids[position]!)?.apiHistoryCompressionCandidate) {
      compressionPosition = position;
    }
  }
  const pendingBeforeCompression = new Map<string, string>();
  for (let position = 0; position < runtimeUuids.length; position++) {
    const uuid = runtimeUuids[position]!;
    const entry = byUuid.get(uuid);
    const taskId = entry?.backgroundNotificationReplayTaskId;
    if (position < compressionPosition && taskId) {
      if (entry?.subtype === 'background_notification_delivery') {
        pendingBeforeCompression.delete(taskId);
      } else {
        pendingBeforeCompression.set(taskId, uuid);
      }
    }
    if (
      position === compressionPosition ||
      ((entry?.type !== 'system' ||
        entry?.subtype === 'microcompaction' ||
        entry?.subtype === 'memory_catalog_snapshot' ||
        entry?.subtype === 'permission_context_snapshot' ||
        entry?.subtype === 'input_rejected' ||
        entry?.subtype === 'goal_turn_end' ||
        entry?.subtype === 'background_notification_delivery' ||
        entry?.subtype === 'slash_command') &&
        (compressionPosition < 0 || position > compressionPosition))
    ) {
      modelSet.add(uuid);
    }
  }
  for (const uuid of pendingBeforeCompression.values()) modelSet.add(uuid);
  return { modelSet, compressionPosition };
}

export class SessionApiHistoryAccumulator {
  private history: Content[] = [];
  readonly rejectedPromptIds = new Set<string>();
  /**
   * Per-entry companion to {@link history}: `true` for a cold notification,
   * or `legacyShell` for a cold Shell notice written before prompt ownership
   * was recorded (see {@link isSystemNotificationRecord}).
   *
   * Kept as a parallel array because the authoritative stamp lives on the
   * `ChatRecord` and cannot ride along on `Content` (that type comes from
   * `@google/genai`). Every mutation of `history` is mirrored here so the two
   * can never drift out of alignment.
   */
  private systemNotificationFlags: Array<boolean | 'legacyShell'> = [];
  private notificationIndexByTaskId = new Map<string, number>();
  private pendingBackgroundNotifications = new Map<string, ChatRecord>();
  private compressionCandidate: unknown;
  private summaryTurns: number[] = [];
  private completedToolCallIds = new Set<string>();
  private lastMaterialRecord?: ChatRecord;
  private sideTaskParentId?: string;

  constructor(
    private readonly options: { recoverPendingNotifications?: boolean } = {},
  ) {}

  private trailingInputIndex(): number {
    let index = this.history.length - 1;
    while (this.systemNotificationFlags[index]) index--;
    return index;
  }

  private removeHistoryEntry(index: number): void {
    this.history.splice(index, 1);
    this.systemNotificationFlags.splice(index, 1);
    for (const [taskId, position] of this.notificationIndexByTaskId) {
      if (position === index) this.notificationIndexByTaskId.delete(taskId);
      else if (position > index) {
        this.notificationIndexByTaskId.set(taskId, position - 1);
      }
    }
  }

  private removeRejectedShellNotifications(ids: ReadonlySet<string>): void {
    const inputIndex = this.trailingInputIndex();
    const input = this.history[inputIndex];
    const toolInput =
      input?.role === 'user' &&
      input.parts?.some((part) => part.functionResponse)
        ? input
        : undefined;
    const snapshots: Part[] = [];
    for (let index = this.history.length - 1; index >= 0; index--) {
      const content = this.history[index]!;
      const retained = withoutShellNotificationParts(content, ids);
      if (index === inputIndex && retained && snapshots.length > 0) {
        appendPartsBeforePromptContext(retained, snapshots);
      }
      if (retained === content) continue;
      // Snapshots written after a separate Shell record still belong to the
      // tool request. A reminder-only tail would hide it from continuation.
      const parts = retained?.parts ?? [];
      if (
        toolInput &&
        index > inputIndex &&
        this.systemNotificationFlags[index] &&
        parts.length > 0 &&
        parts.every(
          (part) =>
            part.partMetadata?.[PERMISSION_CONTEXT_METADATA] !== undefined ||
            part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true,
        )
      ) {
        snapshots.unshift(...parts);
        this.removeHistoryEntry(index);
      } else if (retained) {
        this.history[index] = retained;
      } else {
        this.removeHistoryEntry(index);
      }
    }
    this.lastMaterialRecord = undefined;
  }

  add(record: ChatRecord): void {
    // Internal calls have no model-emitted function-call partner.
    if (isInternalCodeModeToolResult(record)) {
      return;
    }
    if (record.type === 'system') {
      if (record.subtype === 'session_source') {
        const source = record.systemPayload as
          | SessionSourceRecordPayload
          | undefined;
        this.sideTaskParentId =
          source?.sourceType === 'side_task' ? source.sourceId : undefined;
        return;
      }
      if (record.subtype === 'microcompaction') {
        const payload = record.systemPayload as
          | MicrocompactionRecordPayload
          | undefined;
        if (Array.isArray(payload?.edits)) {
          replayMicrocompactionEdits(this.history, payload.edits);
        }
        return;
      }
      if (record.subtype === 'background_notification_delivery') {
        const taskId = getBackgroundNotificationReplayTaskId(record);
        if (taskId) {
          this.pendingBackgroundNotifications.delete(taskId);
          const payload = record.systemPayload as
            | BackgroundNotificationDeliveryRecordPayload
            | undefined;
          if (payload?.deliveredTurn === true) {
            const entryIndex = this.notificationIndexByTaskId.get(taskId);
            if (
              entryIndex !== undefined &&
              entryIndex < this.history.length &&
              entryIndex < this.systemNotificationFlags.length
            ) {
              this.systemNotificationFlags[entryIndex] = false;
              markApiHistoryDeliveredNotificationTurn(
                this.history[entryIndex]!,
              );
            }
            this.notificationIndexByTaskId.delete(taskId);
          }
        }
        return;
      }
      if (record.subtype === 'permission_context_snapshot') {
        const snapshot = record.message?.parts?.[0];
        if (
          snapshot &&
          findLatestPermissionContext([{ role: 'user', parts: [snapshot] }]) &&
          typeof snapshot.text === 'string' &&
          findLatestPermissionContext(this.history)?.text !== snapshot.text
        ) {
          const length = this.history.length;
          appendPermissionContext(this.history, { ...snapshot });
          if (this.history.length > length)
            this.systemNotificationFlags.push(false);
        }
        return;
      }
      if (record.subtype === 'memory_catalog_snapshot') {
        const snapshot = record.message?.parts?.[0];
        if (
          snapshot?.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true &&
          typeof snapshot.text === 'string'
        ) {
          if (
            findLatestAutoMemorySnapshot(this.history)?.text === snapshot.text
          ) {
            return;
          }
          const length = this.history.length;
          appendAutoMemorySnapshot(this.history, { ...snapshot });
          if (this.history.length > length) {
            this.systemNotificationFlags.push(false);
          }
        }
        return;
      }
      if (record.subtype === 'input_rejected') {
        const rejectedIndex = this.trailingInputIndex();
        const prompt = this.history[rejectedIndex];
        if (
          prompt &&
          record.promptId &&
          isPromptEntry(prompt) &&
          getApiHistoryPromptId(prompt) === record.promptId
        ) {
          this.rejectedPromptIds.add(record.promptId);
          // A legacy Shell notice has no owner to attach to on normal replay.
          // Only the rejection of the immediately preceding input removes it.
          for (
            let index = this.history.length - 1;
            index > rejectedIndex;
            index--
          ) {
            if (this.systemNotificationFlags[index] === 'legacyShell') {
              this.removeHistoryEntry(index);
            }
          }
          this.removeHistoryEntry(rejectedIndex);
          this.lastMaterialRecord = undefined;
        }
        const shellNotificationIds = new Set(
          getRejectedShellNotificationIds(record.systemPayload),
        );
        if (shellNotificationIds.size > 0) {
          this.removeRejectedShellNotifications(shellNotificationIds);
        }
        return;
      }
      if (record.subtype === 'slash_command') {
        const previous = this.lastMaterialRecord;
        // ACP records local command input as user and its output as a system
        // result. Neither belongs in model history. TUI invocations fence off
        // earlier input, including custom commands submitted to the model.
        if (isCompletedLocalSlashCommandInput(previous, record)) {
          this.history.pop();
          this.systemNotificationFlags.pop();
        }
        if (previous?.type === 'user') this.lastMaterialRecord = undefined;
        return;
      }
      if (record.subtype === 'goal_turn_end') {
        const payload = record.systemPayload as
          | GoalTurnEndRecordPayload
          | undefined;
        const previous = this.lastMaterialRecord;
        const permit = record.goalContext;
        if (
          previous?.type === 'tool_result' &&
          typeof permit?.goalId === 'string' &&
          permit.goalId.length > 0 &&
          typeof permit.turnId === 'string' &&
          permit.turnId.length > 0 &&
          Number.isInteger(permit.revision) &&
          previous.goalContext?.goalId === permit.goalId &&
          previous.goalContext.revision === permit.revision &&
          previous.goalContext.turnId === permit.turnId &&
          previous.message?.parts?.some(
            (part) => part.functionResponse?.id === payload?.toolCallId,
          ) &&
          hasUniqueToolResult(this.history, payload?.toolCallId)
        ) {
          this.completedToolCallIds.add(payload!.toolCallId);
        }
        return;
      }
      if (!isApiHistoryCompressionCandidate(record)) return;
      this.rejectedPromptIds.clear();
      const payload = record.systemPayload as ChatCompressionRecordPayload;
      this.compressionCandidate = payload.compressedHistory;
      this.summaryTurns = getSummaryTurns(record);
      const directoryContextIndices = new Set(
        Array.isArray(payload.directoryContextIndices)
          ? payload.directoryContextIndices
          : [],
      );
      this.history = Array.isArray(payload.compressedHistory)
        ? payload.compressedHistory.map((content, index) => {
            const copy = copyContentForApiHistory(content);
            markApiHistoryPrompt(copy, payload.promptIds?.[index]);
            if (directoryContextIndices.has(index)) {
              markApiHistoryDirectoryContext(copy);
            }
            return copy;
          })
        : [];
      markCompressedHistory(this.history, payload.contextPrefixLength);
      // Compressed history is raw `Content[]` with no source record behind it,
      // so no entry can claim the authoritative notification stamp.
      this.systemNotificationFlags = this.history.map(() => false);
      this.notificationIndexByTaskId.clear();
      this.completedToolCallIds = new Set(
        Array.isArray(payload.completedToolCallIds)
          ? payload.completedToolCallIds.filter((toolCallId) =>
              hasUniqueToolResult(this.history, toolCallId),
            )
          : [],
      );
      // Pending notices were saved before admission, so the live snapshot
      // omits them. Reopening must recover them because the live queue is gone.
      if (!this.options.recoverPendingNotifications)
        this.pendingBackgroundNotifications.clear();
      for (const [
        taskId,
        notification,
      ] of this.pendingBackgroundNotifications.entries()) {
        const lengthBeforeReplay = this.history.length;
        appendApiHistoryRecord(
          this.history,
          notification,
          this.completedToolCallIds,
        );
        if (this.history.length > lengthBeforeReplay) {
          const isCold = isSystemNotificationRecord(notification);
          this.systemNotificationFlags.push(isCold);
          if (isCold) {
            this.notificationIndexByTaskId.set(taskId, this.history.length - 1);
          }
        }
      }
      this.lastMaterialRecord = undefined;
      return;
    }

    if (
      this.compressionCandidate !== undefined &&
      !Array.isArray(this.compressionCandidate)
    ) {
      return;
    }
    if (
      !record.message ||
      record.subtype === 'realtime_message' ||
      isExternalRecordExcludedFromModelContext(record)
    ) {
      return;
    }
    const isColdNotification = isSystemNotificationRecord(record);
    if (isColdNotification && record.promptId) {
      const prompt = this.history[this.trailingInputIndex()];
      if (
        prompt &&
        isPromptEntry(prompt) &&
        getApiHistoryPromptId(prompt) === record.promptId
      ) {
        appendPartsBeforePromptContext(
          prompt,
          copyContentForApiHistory(record.message).parts ?? [],
        );
      }
      // An explicitly attached notice without its prompt is display-only.
      return;
    }
    if (record.notificationAwaitingDelivery) {
      const taskId = getBackgroundNotificationReplayTaskId(record);
      if (taskId) this.pendingBackgroundNotifications.set(taskId, record);
    }
    for (const part of record.message.parts ?? []) {
      if (part.functionCall?.id) {
        this.completedToolCallIds.delete(part.functionCall.id);
      }
      if (part.functionResponse?.id) {
        this.completedToolCallIds.delete(part.functionResponse.id);
      }
    }
    const lengthBeforeAppend = this.history.length;
    appendApiHistoryRecord(this.history, record, this.completedToolCallIds);
    if (record.type === 'tool_result' && record.subtype === 'tool_loop_end') {
      const callId = record.toolCallResult?.callId;
      if (
        callId &&
        record.message.parts?.some(
          (part) => part.functionResponse?.id === callId,
        ) &&
        hasUniqueToolResult(this.history, callId)
      ) {
        this.completedToolCallIds.add(callId);
      }
    }
    // A `mid_turn_user_message` merges into the previous entry instead of
    // pushing; only a real append gets a flag, so the two arrays stay aligned.
    if (this.history.length > lengthBeforeAppend) {
      // Forking remaps prompt IDs. Only the copied record and the side-task
      // source together prove that this prompt belongs to the parent.
      if (
        record.type === 'user' &&
        !record.subtype &&
        this.sideTaskParentId &&
        record.forkedFrom?.sessionId === this.sideTaskParentId &&
        record.forkedFrom.messageUuid === record.uuid
      ) {
        markInheritedSideTaskPrompt(this.history[lengthBeforeAppend]!);
      }
      this.systemNotificationFlags.push(
        isColdNotification && isLegacyShellNotification(record)
          ? 'legacyShell'
          : isColdNotification,
      );
      if (isColdNotification) {
        const taskId = (
          record.systemPayload as NotificationRecordPayload | undefined
        )?.backgroundTask?.taskId;
        if (typeof taskId === 'string' && taskId) {
          this.notificationIndexByTaskId.set(taskId, this.history.length - 1);
        }
      } else if (
        record.provenance === 'system' &&
        record.subtype === 'notification' &&
        record.deliveredTurn === true
      ) {
        markApiHistoryDeliveredNotificationTurn(
          this.history[this.history.length - 1]!,
        );
      }
    }
    this.lastMaterialRecord = record;
  }

  getSummaryTurnState(): { summaryTurns?: number[] } {
    return this.summaryTurns.length ? { summaryTurns: this.summaryTurns } : {};
  }

  getCompletedToolCallIds(): string[] {
    return [...this.completedToolCallIds];
  }

  getPendingBackgroundNotificationTaskIds(): string[] {
    return [...this.pendingBackgroundNotifications.keys()];
  }

  finish(options: BuildApiHistoryOptions = {}): Content[] {
    return this.finishSession(options).apiHistory;
  }

  /**
   * The same projection as {@link finish}, plus how many TRAILING entries of
   * the returned history came from records the recorder stamped as cold
   * system-injected background notifications, persisted before any turn ran.
   *
   * This is the authoritative provenance signal that `Content` cannot carry
   * (its type comes from `@google/genai`). Session recovery uses it to tell a
   * real user prompt that happens to look like a `<task-notification>`
   * envelope from a cold notification record — the two are identical by shape,
   * and only the record's own stamp separates them. A notification entry the
   * send path stamped as a turn's own user entry (`deliveredTurn` on the
   * source record) is not counted: left unanswered it is treated as an
   * interrupted prompt, not a cold record, so it must stay classifiable. A
   * trailing COUNT rather than a full index set is all a consumer needs,
   * because the only question ever asked is how far back from the end the
   * cold-notification run reaches.
   *
   * The count is derived here, alongside the entries, so it survives
   * `stripThoughtsFromHistory` dropping entries: the flags are filtered in
   * lockstep with the history they describe.
   */
  finishSession(options: BuildApiHistoryOptions = {}): {
    apiHistory: Content[];
    trailingSystemNotifications: number;
  } {
    if (
      this.compressionCandidate !== undefined &&
      !Array.isArray(this.compressionCandidate)
    ) {
      return {
        apiHistory: (this.compressionCandidate as Content[]).map(
          copyContentForApiHistory,
        ),
        trailingSystemNotifications: 0,
      };
    }
    let apiHistory = this.history;
    let flags = this.systemNotificationFlags;
    if (options.stripThoughtsFromHistory) {
      const keptHistory: Content[] = [];
      const keptFlags: boolean[] = [];
      for (let i = 0; i < apiHistory.length; i++) {
        const stripped = stripThoughtsFromContent(apiHistory[i]!);
        if (stripped === null) continue;
        keptHistory.push(stripped);
        keptFlags.push(Boolean(flags[i]));
      }
      apiHistory = keptHistory;
      flags = keptFlags;
    }
    let trailingSystemNotifications = 0;
    for (let i = flags.length - 1; i >= 0 && flags[i]; i--) {
      trailingSystemNotifications++;
    }
    return {
      apiHistory: restoreMemoryCatalogs(apiHistory),
      trailingSystemNotifications,
    };
  }
}

export function isApiHistoryCompressionCandidate(record: ChatRecord): boolean {
  if (record.type !== 'system' || record.subtype !== 'chat_compression') {
    return false;
  }
  const payload = record.systemPayload as
    | ChatCompressionRecordPayload
    | undefined;
  return Boolean(payload?.compressedHistory);
}

export function buildApiHistoryFromConversation(
  conversation: { messages: readonly ChatRecord[] },
  options: BuildApiHistoryOptions = {},
): Content[] {
  return buildSessionHistoryFromConversation(conversation, options).apiHistory;
}

export function buildSessionHistoryFromConversation(
  conversation: { messages: readonly ChatRecord[] },
  options: BuildApiHistoryOptions = {},
): {
  apiHistory: Content[];
  completedToolCallIds?: string[];
  trailingSystemNotifications: number;
} {
  const accumulator = new SessionApiHistoryAccumulator();
  for (const record of conversation.messages) accumulator.add(record);
  const { apiHistory, trailingSystemNotifications } =
    accumulator.finishSession(options);
  const completedToolCallIds = accumulator
    .getCompletedToolCallIds()
    .filter((toolCallId) => hasUniqueToolResult(apiHistory, toolCallId));
  return {
    apiHistory,
    ...(completedToolCallIds.length > 0 ? { completedToolCallIds } : {}),
    // Always present, including as 0: unlike `completedToolCallIds`, zero is
    // not the absence of information. It is the recorder affirmatively saying
    // the tail is NOT a system notification, which is precisely what stops an
    // envelope-shaped real prompt from being trimmed. Omitting it would drop
    // the consumer back to shape-only guessing.
    trailingSystemNotifications,
  };
}
