/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import {
  markToolResultDisplayRestored,
  restoreToolResultDisplayEnvelope,
  wasToolResultDisplayRestored,
} from './tool-result-display-envelope.js';

export type TranscriptRecordType =
  | 'user'
  | 'assistant'
  | 'tool_result'
  | 'system';

export interface TranscriptProjectionDiagnostic {
  readonly code: string;
  readonly severity: 'info' | 'warning' | 'error';
  readonly message: string;
  readonly affectsCompleteness: boolean;
  readonly recordIndex?: number;
  readonly recordId?: string;
  readonly path?: string;
}

export interface TranscriptRecordInput {
  readonly uuid: string;
  readonly parentUuid: string | null;
  readonly sessionId: string;
  readonly promptId?: string;
  readonly daemonPromptId?: string;
  readonly timestamp?: string;
  readonly type: TranscriptRecordType;
  readonly subtype?: string;
  readonly message?: {
    readonly role?: string;
    readonly parts?: readonly unknown[];
  };
  readonly model?: unknown;
  readonly sessionModelId?: unknown;
  readonly usageMetadata?: unknown;
  readonly toolCallResult?: unknown;
  readonly systemPayload?: unknown;
  readonly externalRecordKey?: string;
  readonly forkedFrom?: {
    readonly sessionId: string;
    readonly messageUuid: string;
  };
}

export const USER_PROMPT_SUBMIT_CONTEXT_OPEN =
  '<qwen:user-prompt-submit-context>';
export const USER_PROMPT_SUBMIT_CONTEXT_CLOSE =
  '</qwen:user-prompt-submit-context>';

export interface UserTranscriptDisplayProjection<TPart = unknown> {
  /**
   * Authoritative pre-hook display text when provenance metadata is present.
   * An empty string is meaningful and must not fall back to model-facing parts.
   */
  readonly displayText: string | undefined;
  /**
   * User-visible model parts. With display metadata, text parts are omitted in
   * favor of `displayText`; non-text parts (for example images) are retained.
   */
  readonly parts: readonly TPart[];
}

export interface TranscriptReplayGapInput {
  readonly childUuid: string;
  readonly missingParentUuid: string;
}

export interface PreparedTranscriptRecords {
  readonly sessionId?: string;
  readonly records: readonly TranscriptRecordInput[];
  readonly gaps: readonly TranscriptReplayGapInput[];
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
}

export type TranscriptRecordPreparationErrorCode =
  | 'invalid_records'
  | 'leaf_not_found'
  | 'mixed_session_ids';

export class TranscriptRecordPreparationError extends TypeError {
  constructor(
    readonly code: TranscriptRecordPreparationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'TranscriptRecordPreparationError';
  }
}

export interface PrepareTranscriptRecordsOptions {
  readonly leafUuid?: string;
}

export interface TranscriptUuidChainResult {
  readonly uuids: readonly string[];
  readonly gaps: readonly TranscriptReplayGapInput[];
  readonly cycleUuid?: string;
}

export const GENERATED_UI_STATE_SUBTYPE = 'generated_ui_state';

export const RECORD_TYPES = new Set<TranscriptRecordType>([
  'user',
  'assistant',
  'tool_result',
  'system',
]);

export const ARTIFACT_RECORD_SUBTYPES: ReadonlySet<string> = new Set([
  'session_artifact_event',
  'session_artifact_snapshot',
]);

export const MANAGED_SESSION_RECORD_SUBTYPES: ReadonlySet<string> = new Set([
  'managed_session_header_v1',
  'managed_session_event_v1',
  'managed_session_commit_v1',
  'managed_session_snapshot_base_v1',
]);

export const NON_CONVERSATION_RECORD_SUBTYPES: ReadonlySet<string> = new Set([
  'session_sources_snapshot',
  GENERATED_UI_STATE_SUBTYPE,
  ...MANAGED_SESSION_RECORD_SUBTYPES,
]);

export const KNOWN_RECORD_SUBTYPES: ReadonlySet<string> = new Set([
  'chat_compression',
  'microcompaction',
  'memory_catalog_snapshot',
  'permission_context_snapshot',
  'input_rejected',
  'slash_command',
  'session_clear',
  'ui_telemetry',
  'at_command',
  'attribution_snapshot',
  'notification',
  'background_task_completed',
  'background_notification_delivery',
  'cron',
  'mid_turn_user_message',
  'realtime_message',
  'custom_title',
  'parent_session',
  'rewind',
  'agent_bootstrap',
  'agent_launch_prompt',
  'agent_retry',
  'agent_session_ready',
  'file_history_snapshot',
  'session_source',
  'session_model',
  'omni_recall',
  'session_execution_engine',
  'session_sources_snapshot',
  GENERATED_UI_STATE_SUBTYPE,
  'session_approval_mode',
  'session_workflow_mode',
  'session_automatic_memory',
  'branch_checkpoint',
  'goal_state',
  'goal_runtime',
  'goal_turn_end',
  'code_mode_tool_result',
  'tool_loop_end',
  'turn_result',
  'turn_attempt',
  'user_text_elements',
  'instruction',
  'agent_mention',
  'agent_message',
  ...ARTIFACT_RECORD_SUBTYPES,
  ...MANAGED_SESSION_RECORD_SUBTYPES,
]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasManualSkillActivation(
  payload: unknown,
): payload is { skillActivation: { trigger: 'manual'; source?: unknown } } {
  return (
    isObjectRecord(payload) &&
    isObjectRecord(payload['skillActivation']) &&
    payload['skillActivation']['trigger'] === 'manual'
  );
}

export function stripGeneratedAttachmentTokens(
  displayText: string,
  systemPayload: unknown,
): string {
  const payload = isObjectRecord(systemPayload) ? systemPayload : undefined;
  const references = payload?.['attachmentReferences'];
  if (!Array.isArray(references)) return displayText;
  const tokens = references.flatMap((reference) => {
    if (
      !isObjectRecord(reference) ||
      reference['type'] !== 'resource' ||
      typeof reference['attachmentId'] !== 'string'
    ) {
      return [];
    }
    return [`@attachment:///${encodeURIComponent(reference['attachmentId'])}`];
  });
  if (tokens.length === 0) return displayText;
  const tokenText = tokens.join('\n');
  if (displayText === tokenText) return '';
  const suffix = `\n\n${tokenText}`;
  return displayText.endsWith(suffix)
    ? displayText.slice(0, -suffix.length)
    : displayText;
}

export function wrapUserPromptSubmitContext(context: string): string {
  return `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n${context}\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
}

export function isUserPromptSubmitContextPartText(text: string): boolean {
  const trimmed = text.trim();
  const prefix = `${USER_PROMPT_SUBMIT_CONTEXT_OPEN}\n`;
  const suffix = `\n${USER_PROMPT_SUBMIT_CONTEXT_CLOSE}`;
  if (!trimmed.startsWith(prefix) || !trimmed.endsWith(suffix)) {
    return false;
  }
  const body = trimmed.slice(prefix.length, -suffix.length);
  return (
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_OPEN) &&
    !body.includes(USER_PROMPT_SUBMIT_CONTEXT_CLOSE)
  );
}

function isUserPromptSubmitContextPart(part: unknown): boolean {
  return (
    isObjectRecord(part) &&
    typeof part['text'] === 'string' &&
    isUserPromptSubmitContextPartText(part['text'])
  );
}

/**
 * Selects the user-visible projection of a transcript record.
 *
 * New user-prompt records pair authoritative `systemPayload.displayText` with
 * `hookContext` provenance. Released `displayText`-only records use a complete
 * final hook-context part as equivalent pairing evidence. For tag-only
 * third-party records with no metadata, only that complete final part is
 * removed. Legacy records without either shape retain their model-facing parts.
 */
export function projectUserTranscriptForDisplay<TPart>(record: {
  readonly message?: {
    readonly parts?: readonly TPart[];
  };
  readonly systemPayload?: unknown;
}): UserTranscriptDisplayProjection<TPart> {
  const parts = record.message?.parts ?? [];
  const hasFinalHookContextPart =
    parts.length > 1 && isUserPromptSubmitContextPart(parts[parts.length - 1]);
  const payload = isObjectRecord(record.systemPayload)
    ? record.systemPayload
    : undefined;
  const isUserPromptPayload =
    payload &&
    (typeof payload['hookContext'] === 'string' || hasFinalHookContextPart);
  const displayText =
    isUserPromptPayload && typeof payload['displayText'] === 'string'
      ? payload['displayText']
      : undefined;
  if (displayText !== undefined) {
    const visibleParts = parts.filter(
      (part) => !isObjectRecord(part) || typeof part['text'] !== 'string',
    );
    return { displayText, parts: visibleParts };
  }

  if (payload === undefined && hasFinalHookContextPart) {
    return { displayText: undefined, parts: parts.slice(0, -1) };
  }
  return { displayText: undefined, parts };
}

function diagnostic(
  code: string,
  message: string,
  affectsCompleteness: boolean,
  fields: Pick<
    TranscriptProjectionDiagnostic,
    'recordIndex' | 'recordId' | 'path'
  > = {},
  severity: TranscriptProjectionDiagnostic['severity'] = affectsCompleteness
    ? 'warning'
    : 'info',
): TranscriptProjectionDiagnostic {
  return {
    code,
    severity,
    message,
    affectsCompleteness,
    ...fields,
  };
}

export function isTranscriptConversationRecord(
  record: Pick<TranscriptRecordInput, 'type' | 'subtype'>,
): boolean {
  return (
    !isTranscriptArtifactRecord(record) &&
    !(
      record.type === 'system' &&
      typeof record.subtype === 'string' &&
      NON_CONVERSATION_RECORD_SUBTYPES.has(record.subtype)
    )
  );
}

export function isTranscriptArtifactRecord(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'system' &&
    typeof record.subtype === 'string' &&
    ARTIFACT_RECORD_SUBTYPES.has(record.subtype)
  );
}

export function selectActiveSideArtifactRecordUuids(
  records: ReadonlyArray<{
    type?: unknown;
    subtype?: unknown;
    uuid: string;
    parentUuid: string | null;
  }>,
  activeRecordUuids: readonly string[],
): string[] {
  const activeUuids = new Set(activeRecordUuids);
  // A transcript that never held a conversation turn (every record is
  // system metadata) has no conversation tail to segment against and no
  // abandoned branch to exclude: every side artifact record belongs to
  // the session's only branch. Include them all so the projection
  // delivers the same set the whole-transcript rebuild counts and the
  // recorder stamps — otherwise the derived sidecar oscillates between
  // the two definitions depending on which surface opened last. A file
  // that holds conversation records anywhere (even off the active chain,
  // e.g. rewound away) keeps the active-segment rule below, which
  // excludes the abandoned branch's artifacts.
  if (!records.some((record) => record.type !== 'system')) {
    return records
      .filter((record) => isTranscriptArtifactRecord(record))
      .map((record) => record.uuid);
  }
  const firstActiveUuid = activeRecordUuids[0];
  const firstActiveIndex =
    firstActiveUuid === undefined
      ? -1
      : records.findIndex((record) => record.uuid === firstActiveUuid);
  const nextActiveUuidByIndex = new Map<number, string>();
  const nextBlockingUuidByIndex = new Map<number, string>();
  let nextActiveUuid: string | undefined;
  let nextBlockingUuid: string | undefined;
  for (let index = records.length - 1; index >= 0; index--) {
    if (nextActiveUuid !== undefined) {
      nextActiveUuidByIndex.set(index, nextActiveUuid);
    }
    if (nextBlockingUuid !== undefined) {
      nextBlockingUuidByIndex.set(index, nextBlockingUuid);
    }
    const record = records[index]!;
    if (activeUuids.has(record.uuid)) {
      nextActiveUuid = record.uuid;
      nextBlockingUuid = undefined;
    } else if (
      !isTranscriptArtifactRecord(record) &&
      !(
        record.type === 'system' &&
        (record.subtype === 'custom_title' ||
          record.subtype === 'session_sources_snapshot' ||
          record.subtype === GENERATED_UI_STATE_SUBTYPE)
      )
    ) {
      nextBlockingUuid = record.uuid;
    }
  }

  const selected: string[] = [];
  const includedSideArtifactUuids = new Set<string>();
  let previousActiveUuid: string | undefined;
  for (let index = 0; index < records.length; index++) {
    const record = records[index]!;
    if (activeUuids.has(record.uuid)) {
      previousActiveUuid = record.uuid;
      continue;
    }
    if (!isTranscriptArtifactRecord(record)) continue;

    const nextUuid = nextActiveUuidByIndex.get(index);
    const isInActiveSegment =
      !nextBlockingUuidByIndex.has(index) &&
      (nextUuid !== undefined
        ? activeUuids.has(nextUuid)
        : previousActiveUuid !== undefined &&
          activeUuids.has(previousActiveUuid));
    if (
      record.parentUuid !== null &&
      (activeUuids.has(record.parentUuid) ||
        includedSideArtifactUuids.has(record.parentUuid)) &&
      isInActiveSegment &&
      (record.parentUuid === previousActiveUuid ||
        includedSideArtifactUuids.has(record.parentUuid))
    ) {
      selected.push(record.uuid);
      includedSideArtifactUuids.add(record.uuid);
    } else if (
      record.parentUuid === null &&
      index < firstActiveIndex &&
      isInActiveSegment
    ) {
      selected.push(record.uuid);
      includedSideArtifactUuids.add(record.uuid);
    }
  }
  return selected;
}

export function isGeneratedUiStateRecord(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'system' && record.subtype === GENERATED_UI_STATE_SUBTYPE
  );
}

/**
 * A side save belongs to the active branch if it hangs from a conversation
 * record on that branch. Follow any non-conversation parents to that record.
 */
export function selectActiveGeneratedUiStateRecordUuids(
  records: ReadonlyArray<
    Pick<TranscriptRecordInput, 'type' | 'subtype' | 'uuid' | 'parentUuid'>
  >,
  activeRecordUuids: readonly string[],
): string[] {
  const saves = records.filter(isGeneratedUiStateRecord);
  if (saves.length === 0) return [];
  const active = new Set(activeRecordUuids);
  const byUuid = new Map<string, (typeof records)[number]>();
  for (const record of records) {
    if (!byUuid.has(record.uuid)) byUuid.set(record.uuid, record);
  }
  const selected: string[] = [];
  for (const record of saves) {
    let parent = record.parentUuid;
    const seen = new Set<string>();
    while (parent !== null && !active.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const next = byUuid.get(parent);
      if (!next || isTranscriptConversationRecord(next)) break;
      parent = next.parentUuid;
    }
    if (parent !== null && active.has(parent)) selected.push(record.uuid);
  }
  return selected;
}

export function isInternalCodeModeToolResult(record: {
  readonly type?: unknown;
  readonly subtype?: unknown;
}): boolean {
  return (
    record.type === 'tool_result' && record.subtype === 'code_mode_tool_result'
  );
}

export interface ValidateTranscriptRecordOptions {
  readonly restoreToolResultDisplay?: boolean;
}

export function validateTranscriptRecord(
  value: unknown,
  recordIndex?: number,
  options?: ValidateTranscriptRecordOptions,
): {
  readonly record?: TranscriptRecordInput;
  readonly diagnostics: readonly TranscriptProjectionDiagnostic[];
} {
  const diagnostics: TranscriptProjectionDiagnostic[] = [];
  if (!isObjectRecord(value)) {
    diagnostics.push(
      diagnostic(
        'invalid_record',
        'Skipped a transcript record that is not an object.',
        true,
        { recordIndex },
      ),
    );
    return { diagnostics };
  }

  const uuid = value['uuid'];
  const parentUuid = value['parentUuid'];
  const sessionId = value['sessionId'];
  const type = value['type'];
  const recordId = typeof uuid === 'string' ? uuid : undefined;
  if (
    typeof uuid !== 'string' ||
    uuid.length === 0 ||
    (typeof parentUuid !== 'string' && parentUuid !== null) ||
    typeof sessionId !== 'string' ||
    sessionId.length === 0
  ) {
    diagnostics.push(
      diagnostic(
        'invalid_record',
        'Skipped a transcript record with invalid identity fields.',
        true,
        { recordIndex, recordId },
      ),
    );
    return { diagnostics };
  }
  if (
    typeof type !== 'string' ||
    !RECORD_TYPES.has(type as TranscriptRecordType)
  ) {
    diagnostics.push(
      diagnostic(
        'unknown_record_or_part',
        'Skipped a transcript record with an unknown record type.',
        true,
        { recordIndex, recordId },
      ),
    );
    return { diagnostics };
  }

  const timestamp = value['timestamp'];
  if (
    timestamp !== undefined &&
    (typeof timestamp !== 'string' ||
      !Number.isFinite(new Date(timestamp).getTime()))
  ) {
    diagnostics.push(
      diagnostic(
        'invalid_timestamp',
        'Ignored an invalid transcript record timestamp.',
        false,
        { recordIndex, recordId, path: 'timestamp' },
      ),
    );
  }

  const subtype = value['subtype'];
  if (
    subtype !== undefined &&
    (typeof subtype !== 'string' || !KNOWN_RECORD_SUBTYPES.has(subtype))
  ) {
    diagnostics.push(
      diagnostic(
        'unknown_record_or_part',
        'The transcript record has an unknown subtype.',
        true,
        { recordIndex, recordId, path: 'subtype' },
      ),
    );
  }

  let message: TranscriptRecordInput['message'];
  if (value['message'] !== undefined) {
    if (!isObjectRecord(value['message'])) {
      diagnostics.push(
        diagnostic(
          'malformed_part',
          'Ignored a malformed transcript message payload.',
          true,
          { recordIndex, recordId, path: 'message' },
        ),
      );
    } else {
      const parts = value['message']['parts'];
      if (parts !== undefined && !Array.isArray(parts)) {
        diagnostics.push(
          diagnostic(
            'malformed_part',
            'Ignored malformed transcript message parts.',
            true,
            { recordIndex, recordId, path: 'message.parts' },
          ),
        );
      }
      message = {
        ...(typeof value['message']['role'] === 'string'
          ? { role: value['message']['role'] }
          : {}),
        ...(Array.isArray(parts) ? { parts } : {}),
      };
    }
  }

  const normalizedRecord = {
    ...value,
    uuid,
    parentUuid,
    sessionId,
    promptId:
      typeof value['promptId'] === 'string' && value['promptId'].trim()
        ? value['promptId']
        : undefined,
    daemonPromptId:
      typeof value['daemonPromptId'] === 'string' &&
      value['daemonPromptId'].trim().length > 0
        ? value['daemonPromptId']
        : undefined,
    type: type as TranscriptRecordType,
    ...(typeof subtype === 'string' ? { subtype } : { subtype: undefined }),
    ...(typeof timestamp === 'string' &&
    Number.isFinite(new Date(timestamp).getTime())
      ? { timestamp }
      : { timestamp: undefined }),
    ...(message ? { message } : { message: undefined }),
  };
  const record =
    options?.restoreToolResultDisplay === false
      ? normalizedRecord
      : restoreToolResultDisplayEnvelope(normalizedRecord, {
          onCorruptEnvelope: (error) => {
            diagnostics.push(
              diagnostic(
                'corrupt_tool_result_display',
                `Dropped a corrupt tool result display envelope: ${error}.`,
                false,
                {
                  recordIndex,
                  recordId,
                  path: 'toolCallResult.resultDisplay',
                },
                'warning',
              ),
            );
          },
        });
  return {
    record,
    diagnostics,
  };
}

export function selectTranscriptLeaf(
  records: readonly TranscriptRecordInput[],
  leafUuid?: string,
): string | undefined {
  if (leafUuid !== undefined) {
    return records.some(
      (record) =>
        record.uuid === leafUuid && isTranscriptConversationRecord(record),
    )
      ? leafUuid
      : undefined;
  }
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record && isTranscriptConversationRecord(record)) return record.uuid;
  }
  return undefined;
}

export function walkTranscriptUuidChain(
  leafUuid: string,
  lookup: (uuid: string) => TranscriptRecordInput | undefined,
): TranscriptUuidChainResult {
  const uuids: string[] = [];
  const gaps: TranscriptReplayGapInput[] = [];
  const visited = new Set<string>();
  let currentUuid: string | null = leafUuid;
  let cycleUuid: string | undefined;

  while (currentUuid) {
    if (visited.has(currentUuid)) {
      cycleUuid = currentUuid;
      break;
    }
    visited.add(currentUuid);
    const record = lookup(currentUuid);
    if (!record) break;
    uuids.push(currentUuid);
    if (!record.parentUuid) break;
    if (!lookup(record.parentUuid)) {
      gaps.push({
        childUuid: currentUuid,
        missingParentUuid: record.parentUuid,
      });
      break;
    }
    currentUuid = record.parentUuid;
  }

  uuids.reverse();
  return { uuids, gaps, ...(cycleUuid ? { cycleUuid } : {}) };
}

export function aggregateTranscriptRecordFragments<
  T extends TranscriptRecordInput,
>(records: readonly T[]): T {
  const first = records[0];
  if (!first) {
    throw new Error('Cannot aggregate empty transcript record array');
  }
  const base = { ...first } as Record<string, unknown>;
  let messageParts: unknown[] | undefined = first.message
    ? [...(first.message.parts ?? [])]
    : undefined;
  let message = first.message
    ? { ...first.message, parts: messageParts }
    : undefined;

  for (let index = 1; index < records.length; index += 1) {
    const record = records[index]!;
    if (record.message !== undefined) {
      if (message && messageParts) {
        if (record.message.parts) {
          for (const part of record.message.parts) {
            messageParts.push(part);
          }
        }
        message = { role: message.role, parts: messageParts };
      } else {
        messageParts = [...(record.message.parts ?? [])];
        message = { ...record.message, parts: messageParts };
      }
    }
    if (record.usageMetadata) base['usageMetadata'] = record.usageMetadata;
    if (record.toolCallResult && !base['toolCallResult']) {
      base['toolCallResult'] = record.toolCallResult;
    }
    if (record.model && !base['model']) base['model'] = record.model;
    if (
      record.timestamp &&
      (!base['timestamp'] || record.timestamp > String(base['timestamp']))
    ) {
      base['timestamp'] = record.timestamp;
    }
  }
  base['message'] = message;
  const result = base as T;
  if (records.some((record) => wasToolResultDisplayRestored(record))) {
    markToolResultDisplayRestored(result);
  }
  return result;
}

export function prepareTranscriptRecords(
  values: readonly unknown[],
  options: PrepareTranscriptRecordsOptions = {},
): PreparedTranscriptRecords {
  if (!Array.isArray(values)) {
    throw new TranscriptRecordPreparationError(
      'invalid_records',
      'Transcript records must be an array.',
    );
  }

  const diagnostics: TranscriptProjectionDiagnostic[] = [];
  const records: TranscriptRecordInput[] = [];
  const sourceIndexByRecord = new Map<TranscriptRecordInput, number>();
  for (let index = 0; index < values.length; index += 1) {
    const validated = validateTranscriptRecord(values[index], index);
    diagnostics.push(...validated.diagnostics);
    if (validated.record) {
      records.push(validated.record);
      sourceIndexByRecord.set(validated.record, index);
    }
  }

  const sessionIds = new Set(records.map((record) => record.sessionId));
  if (sessionIds.size > 1) {
    throw new TranscriptRecordPreparationError(
      'mixed_session_ids',
      'Transcript records contain multiple session ids.',
    );
  }

  const leafUuid = selectTranscriptLeaf(records, options.leafUuid);
  if (options.leafUuid !== undefined && leafUuid === undefined) {
    throw new TranscriptRecordPreparationError(
      'leaf_not_found',
      'The requested transcript leaf was not found.',
    );
  }
  if (!leafUuid) {
    if (records.length > 0) {
      diagnostics.push(
        diagnostic(
          'artifact_only',
          'The input contains no conversation records.',
          false,
        ),
      );
    }
    return {
      ...(sessionIds.size === 1 ? { sessionId: records[0]!.sessionId } : {}),
      records: [],
      gaps: [],
      diagnostics,
    };
  }

  const fragmentsByUuid = new Map<string, TranscriptRecordInput[]>();
  const firstByUuid = new Map<string, TranscriptRecordInput>();
  for (const record of records) {
    if (!isTranscriptConversationRecord(record)) continue;
    const fragments = fragmentsByUuid.get(record.uuid);
    if (fragments) {
      if (fragments[0]!.parentUuid !== record.parentUuid) {
        diagnostics.push(
          diagnostic(
            'conflicting_parent_uuid',
            'Duplicate transcript record fragments disagree on parentUuid.',
            true,
            {
              recordIndex: sourceIndexByRecord.get(record),
              recordId: record.uuid,
              path: 'parentUuid',
            },
          ),
        );
      }
      fragments.push(record);
    } else {
      fragmentsByUuid.set(record.uuid, [record]);
      firstByUuid.set(record.uuid, record);
    }
  }

  const chain = walkTranscriptUuidChain(leafUuid, (uuid) =>
    firstByUuid.get(uuid),
  );
  for (const gap of chain.gaps) {
    diagnostics.push(
      diagnostic(
        'history_gap',
        'The active transcript chain is missing a parent record.',
        true,
        { recordId: gap.childUuid },
      ),
    );
  }
  if (chain.cycleUuid) {
    diagnostics.push(
      diagnostic(
        'parent_cycle',
        'The active transcript chain contains a parent cycle.',
        true,
        { recordId: chain.cycleUuid },
      ),
    );
  }

  return {
    ...(sessionIds.size === 1 ? { sessionId: records[0]!.sessionId } : {}),
    records: chain.uuids.map((uuid) =>
      aggregateTranscriptRecordFragments(fragmentsByUuid.get(uuid) ?? []),
    ),
    gaps: chain.gaps,
    diagnostics,
  };
}

export function isLifecycleUiTelemetryEvent(uiEvent: unknown): boolean {
  if (
    typeof uiEvent !== 'object' ||
    uiEvent === null ||
    Array.isArray(uiEvent)
  ) {
    return false;
  }
  const eventName = (uiEvent as Record<string, unknown>)['event.name'];
  return (
    eventName === 'request_lifecycle' ||
    eventName === 'tool_lifecycle' ||
    eventName === 'hook_lifecycle'
  );
}

/**
 * Returns the nested-parts array from a `functionResponse`, if present.
 * qwen-code attaches media here (see
 * `coreToolScheduler.createFunctionResponsePart`); the standard
 * `@google/genai` FunctionResponse type does not declare it.
 *
 * Exported so post-compact image extraction/counting walks the SAME
 * carrier the slimmer strips — otherwise the two disagree on where tool
 * media lives and screenshots silently vanish from restoration.
 */
export function getFunctionResponseParts(part: Part): Part[] | undefined {
  const fr = part.functionResponse as { parts?: unknown } | undefined;
  return Array.isArray(fr?.parts) ? (fr.parts as Part[]) : undefined;
}
