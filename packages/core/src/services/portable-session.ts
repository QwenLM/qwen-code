/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';
import { LITE_READ_BUF_SIZE } from '../utils/sessionStorageUtils.js';
import { PERMISSION_CONTEXT_METADATA } from '../core/permission-context.js';
import { AUTO_MEMORY_SNAPSHOT_METADATA } from '../memory/request-context.js';
import { SKILL_RESTORE_EFFECTS_METADATA } from '../tools/skill-utils.js';
import {
  getExplicitThoughtSignatureOrigin,
  THOUGHT_SIGNATURE_ORIGIN_METADATA,
} from '../utils/thoughtUtils.js';
import {
  restoreToolResultDisplayEnvelope,
  isToolResultDisplayEnvelope,
} from '../utils/tool-result-display-envelope.js';
import {
  isInternalCodeModeToolResult,
  MANAGED_SESSION_RECORD_SUBTYPES,
  prepareTranscriptRecords,
  projectUserTranscriptForDisplay,
} from '../utils/transcript-records.js';
import { parseBranchCheckpointPayload } from './branch-points.js';
import {
  type BackgroundNotificationDeliveryRecordPayload,
  type ChatCompressionRecordPayload,
  type ChatRecord,
  type CustomTitleRecordPayload,
  isTurnResultRecordPayload,
  type MicrocompactionRecordPayload,
  type NotificationRecordPayload,
  type SlashCommandRecordPayload,
  type UserPromptRecordPayload,
} from './chatRecordingService.js';
import {
  portableArtifactJournal,
  PortableArtifactReferences,
  type PortableSessionTarget,
} from './portable-session-artifacts.js';
import {
  buildApiHistoryFromConversation,
  SessionApiHistoryAccumulator,
} from './session-api-history.js';
import { SESSION_ARTIFACT_PERSISTENCE_VERSION } from './session-artifact-persistence.js';
import { SESSION_FILE_PATTERN } from './session-cursor-utils.js';
import { recordedSkillActivation } from './user-input-record-payloads.js';
import { remapForkPromptId } from './session-fork-record-remap.js';

// Versioned references use the source tool's path rules to identify the file.
const PORTABLE_TOOL_ARTIFACT_METADATA =
  'qwen-code:portable-tool-artifact-id-v1';

function pick<T extends object, K extends keyof T>(
  value: T,
  ...keys: K[]
): Pick<T, K> {
  return Object.fromEntries(
    keys
      .filter((key) => Object.hasOwn(value, key))
      .map((key) => [key, value[key]]),
  ) as Pick<T, K>;
}

function parseRecords(jsonl: string): ChatRecord[] {
  const records: ChatRecord[] = [];
  const ids = new Map<string, ChatRecord>();
  let bytes = Buffer.byteLength(jsonl);
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue;
    let record: ChatRecord;
    try {
      record = JSON.parse(line) as ChatRecord;
    } catch {
      throw new Error('Malformed session JSONL.');
    }
    if (
      !record ||
      typeof record.cwd !== 'string' ||
      !record.cwd ||
      !record.timestamp ||
      record.parentUuid === '' ||
      (record.systemPayload !== undefined &&
        (!record.systemPayload || typeof record.systemPayload !== 'object')) ||
      (record.promptId !== undefined && typeof record.promptId !== 'string')
    ) {
      throw new Error('Invalid session record.');
    }
    if (
      record.isSidechain ||
      record.subtype === 'parent_session' ||
      (record.subtype === 'session_source' &&
        record.systemPayload &&
        'sourceType' in record.systemPayload &&
        record.systemPayload.sourceType === 'side_task') ||
      (record.subtype && MANAGED_SESSION_RECORD_SUBTYPES.has(record.subtype)) ||
      (record.subtype === 'session_execution_engine' &&
        (record.type !== 'system' ||
          !record.systemPayload ||
          !('engine' in record.systemPayload) ||
          record.systemPayload.version !== 1 ||
          record.systemPayload.engine !== 'legacy'))
    ) {
      throw new Error('Only ordinary local sessions can be transferred.');
    }
    const first = ids.get(record.uuid);
    if (
      first &&
      (record.type !== first.type ||
        record.subtype !== first.subtype ||
        record.parentUuid !== first.parentUuid)
    ) {
      throw new Error('Ambiguous session record identity.');
    }
    ids.set(record.uuid, record);
    // A small JSONL can contain many compressed display envelopes. Bound
    // their cumulative expansion before native history selection.
    if (isToolResultDisplayEnvelope(record.toolCallResult?.resultDisplay)) {
      record = restoreToolResultDisplayEnvelope(record, {
        onCorruptEnvelope: () => {
          throw new Error('Invalid session tool display.');
        },
      });
      if (isToolResultDisplayEnvelope(record.toolCallResult?.resultDisplay)) {
        throw new Error('Nested session tool display.');
      }
      bytes +=
        Buffer.byteLength(JSON.stringify(record)) - Buffer.byteLength(line);
    }
    if (bytes > 160 * 1024 * 1024)
      throw new Error('Session history is too large.');
    records.push(record);
  }
  return records;
}

function portableMessage(
  message: Content,
  cwd: string,
  refs: PortableArtifactReferences,
  remap: (id: string) => string,
): Content {
  if (
    !message ||
    !['user', 'model'].includes(message.role ?? '') ||
    !Array.isArray(message.parts)
  ) {
    throw new Error('Invalid session message.');
  }
  const parts = message.parts.map((part) => {
    if (
      !part ||
      typeof part !== 'object' ||
      Array.isArray(part) ||
      (part.text !== undefined && typeof part.text !== 'string')
    ) {
      throw new Error('Invalid session message part.');
    }
    if (
      part.fileData ||
      part.functionResponse?.parts?.some((p) => p.fileData)
    ) {
      throw new Error('Session depends on an external attachment.');
    }
    if (
      part.partMetadata?.[PERMISSION_CONTEXT_METADATA] ||
      part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA]
    ) {
      return { text: '' };
    }
    const next = pick(
      part,
      'text',
      'thought',
      'thoughtSignature',
      'inlineData',
      'mediaResolution',
      'videoMetadata',
      'executableCode',
      'codeExecutionResult',
      'toolCall',
      'toolResponse',
    );
    const signatureOrigin = getExplicitThoughtSignatureOrigin(part);
    const signatureOriginMetadata = signatureOrigin
      ? { [THOUGHT_SIGNATURE_ORIGIN_METADATA]: signatureOrigin }
      : undefined;
    if (part.functionCall) {
      const { name, args, id } = part.functionCall;
      if (
        message.role !== 'model' ||
        typeof name !== 'string' ||
        !name ||
        (args !== undefined &&
          (!args || typeof args !== 'object' || Array.isArray(args)))
      ) {
        throw new Error('Invalid session tool call.');
      }
      const portableArgs =
        args &&
        refs.toolArguments(
          args,
          cwd,
          name,
          id,
          part.partMetadata?.[PORTABLE_TOOL_ARTIFACT_METADATA],
        );
      const partMetadata =
        portableArgs?.artifactId || signatureOriginMetadata
          ? {
              ...signatureOriginMetadata,
              ...(portableArgs?.artifactId && {
                [PORTABLE_TOOL_ARTIFACT_METADATA]: portableArgs.artifactId,
              }),
            }
          : undefined;
      return {
        ...next,
        functionCall: {
          name,
          id: id && remap(id),
          args: portableArgs?.args,
        },
        ...(partMetadata && { partMetadata }),
      };
    }
    if (part.functionResponse) {
      const { id, name } = part.functionResponse;
      if (message.role !== 'user' || typeof name !== 'string' || !name) {
        throw new Error('Invalid session tool response.');
      }
      const skillRestoreEffects =
        part.partMetadata?.[SKILL_RESTORE_EFFECTS_METADATA];
      return {
        ...next,
        functionResponse: { ...part.functionResponse, id: id && remap(id) },
        ...((skillRestoreEffects === false ||
          typeof skillRestoreEffects === 'string') && {
          partMetadata: {
            [SKILL_RESTORE_EFFECTS_METADATA]: skillRestoreEffects,
          },
        }),
      };
    }
    if (!Object.keys(next).length)
      throw new Error('Unsupported session message part.');
    return signatureOriginMetadata
      ? { ...next, partMetadata: signatureOriginMetadata }
      : next;
  });
  return { role: message.role, parts };
}

function portableToolResult(
  record: ChatRecord,
  refs: PortableArtifactReferences,
  remap: (id: string) => string,
): ChatRecord['toolCallResult'] {
  const result = record.toolCallResult;
  const response = record.message?.parts?.find(
    (part) => part.functionResponse,
  )?.functionResponse;
  const callId = result?.callId ?? response?.id;
  if (response?.id && response.id !== callId)
    throw new Error('Tool result identity mismatch.');
  const tool = response?.name ?? '';
  const cards = refs.cards(result?.artifacts, record.cwd, callId);
  if (!result && !cards.length) return undefined;
  let display: unknown = result?.resultDisplay;
  if (display && typeof display === 'object' && !Array.isArray(display)) {
    display = refs.toolFields(
      display as Record<string, unknown>,
      record.cwd,
      tool,
    );
  }
  const omitted = cards.flatMap(({ title, metadata }) => {
    const artifactId = metadata?.['artifactId'];
    const reason = metadata?.['portableStatus'];
    return typeof artifactId === 'string' && typeof reason === 'string'
      ? [{ title, artifactId, reason }]
      : [];
  });
  if (omitted.length) {
    display = {
      ...(typeof display === 'object' && display !== null
        ? display
        : { returnDisplay: display }),
      _portableArtifacts: omitted,
    };
  }
  return {
    callId: callId && remap(callId),
    status: result?.status,
    errorType: result?.errorType,
    error: result?.error && { name: 'Error', message: result.error.message },
    resultDisplay: display as NonNullable<
      ChatRecord['toolCallResult']
    >['resultDisplay'],
    artifacts: cards.length ? cards : undefined,
  };
}

function portableSystemRecord(
  record: ChatRecord,
  remap: (id: string) => string,
  refs: PortableArtifactReferences,
  taskIdFor: (id: string) => string,
): Pick<ChatRecord, 'subtype' | 'systemPayload'> {
  const { subtype, systemPayload } = record;
  switch (subtype) {
    case 'background_notification_delivery': {
      const { taskId, deliveredTurn } =
        systemPayload as BackgroundNotificationDeliveryRecordPayload;
      return {
        subtype,
        systemPayload: { taskId: taskIdFor(taskId), deliveredTurn },
      };
    }
    case 'branch_checkpoint':
      return {
        subtype,
        systemPayload: parseBranchCheckpointPayload(systemPayload),
      };
    case 'custom_title': {
      const payload = systemPayload as CustomTitleRecordPayload;
      if (typeof payload?.customTitle !== 'string')
        throw new Error('Invalid session title.');
      return {
        subtype,
        systemPayload: {
          customTitle: payload.customTitle,
          titleSource: payload.titleSource,
        },
      };
    }
    case 'chat_compression': {
      const payload = systemPayload as ChatCompressionRecordPayload;
      if (
        !Array.isArray(payload?.compressedHistory) ||
        !payload.compressedHistory.length
      ) {
        throw new Error('Invalid session compression checkpoint.');
      }
      return {
        subtype,
        systemPayload: {
          info:
            payload.info &&
            pick(
              payload.info,
              'compressionStatus',
              'summaryPrefixLength',
              'originalTokenCount',
              'newTokenCount',
              'originalTokenCountIsEstimated',
              'newTokenCountIsEstimated',
              'triggerReason',
            ),
          compressedHistory: payload.compressedHistory.map((entry) =>
            portableMessage(entry, record.cwd, refs, remap),
          ),
          promptIds: payload.promptIds?.map((id) => id && remap(id)),
          summaryTurns: payload.summaryTurns,
          contextPrefixLength: payload.contextPrefixLength,
          summaryPrefixLength: payload.summaryPrefixLength,
          directoryContextIndices: payload.directoryContextIndices,
          completedToolCallIds: payload.completedToolCallIds?.map(remap),
        },
      };
    }
    case 'microcompaction': {
      const payload = systemPayload as MicrocompactionRecordPayload;
      if (!Array.isArray(payload?.edits))
        throw new Error('Invalid session compaction edits.');
      return {
        subtype,
        systemPayload: {
          edits: payload.edits.map(
            ({ source, kind, occurrence, promptId, replacementText }) => ({
              source: source.startsWith('call:')
                ? 'call:' + remap(source.slice(5))
                : source,
              kind,
              occurrence,
              promptId: promptId && remap(promptId),
              replacementText,
            }),
          ),
        },
      };
    }
    case 'turn_result': {
      if (!isTurnResultRecordPayload(systemPayload))
        throw new Error('Invalid session turn result.');
      return {
        subtype,
        systemPayload: {
          ...pick(
            systemPayload,
            'state',
            'startedAt',
            'endedAt',
            'cancelledAt',
            'cancelReason',
            'stopReason',
            'promptText',
            'resultText',
            'promptTextTruncated',
            'resultTruncated',
            'resultCode',
          ),
          promptId: remap(systemPayload.promptId),
          error:
            systemPayload.error && pick(systemPayload.error, 'code', 'message'),
        },
      };
    }
    case 'slash_command': {
      const {
        phase,
        rawCommand,
        sentToModel,
        hiddenInvocation,
        outputHistoryItems,
      } = systemPayload as SlashCommandRecordPayload;
      return {
        subtype,
        systemPayload: {
          phase,
          rawCommand,
          sentToModel,
          hiddenInvocation,
          outputHistoryItems: outputHistoryItems?.map((item) => ({
            type: item['type'],
            text: item['text'],
            sessionArtifacts: refs.cards(item['sessionArtifacts'], record.cwd),
          })),
        },
      };
    }
    case 'input_rejected':
    case 'turn_attempt':
    case 'session_clear':
      return { subtype };
    default:
      // Leave an inert link in the parent chain. In particular, importing
      // settings, writer ownership or rewind backups would affect the host.
      return {};
  }
}

function portableRecord(
  record: ChatRecord,
  sessionId: string,
  refs: PortableArtifactReferences,
  cwd: string,
  taskIdFor: (id: string) => string,
): ChatRecord {
  const { type, promptId, daemonPromptId, subtype } = record;
  const remap = (id: string) =>
    remapForkPromptId(id, record.sessionId, sessionId);
  const base: ChatRecord = {
    ...pick(record, 'uuid', 'parentUuid', 'timestamp', 'version'),
    sessionId,
    type,
    cwd,
    promptId: promptId && remap(promptId),
    daemonPromptId: daemonPromptId && remap(daemonPromptId),
  };
  if (type === 'system')
    return { ...base, ...portableSystemRecord(record, remap, refs, taskIdFor) };
  if (!record.message && type !== 'assistant')
    throw new Error('Missing session message.');
  if (
    record.message &&
    record.message.role !== (type === 'assistant' ? 'model' : 'user')
  ) {
    throw new Error('Invalid session message role.');
  }
  const payload = record.systemPayload as UserPromptRecordPayload | undefined;
  if (payload?.attachmentReferences?.length || payload?.resourceLinks?.length) {
    throw new Error('Session depends on an external attachment.');
  }
  if (subtype === 'agent_mention' || subtype === 'agent_message') {
    throw new Error('Session depends on another agent.');
  }
  const display =
    type === 'user' && typeof payload?.displayText === 'string'
      ? {
          displayText: payload.displayText,
          hookContext: payload.hookContext,
          ...(!subtype && recordedSkillActivation(payload)),
        }
      : undefined;
  // The daemon uses this ID to place output cards on replay. Older local
  // prompts may have only their native ID. Never infer a turn from its order.
  if (
    type === 'user' &&
    !subtype &&
    !daemonPromptId &&
    promptId &&
    refs.hasRestoredTurn(promptId)
  ) {
    base.daemonPromptId = base.promptId;
  }
  const omittedArtifacts =
    type === 'user' && !subtype ? refs.omittedForPrompt(record) : [];
  let systemPayload: ChatRecord['systemPayload'] = omittedArtifacts.length
    ? { ...display, omittedArtifacts }
    : display;
  if (subtype === 'notification' && display) {
    const task = (record.systemPayload as NotificationRecordPayload)
      .backgroundTask;
    if (task) {
      base.notificationAwaitingDelivery = record.notificationAwaitingDelivery;
      systemPayload = {
        displayText: display.displayText,
        backgroundTask: {
          taskId: taskIdFor(task.taskId),
          kind: task.kind,
          status: task.status,
        },
      };
    }
  }
  return {
    ...base,
    subtype,
    provenance: record.provenance,
    deliveredTurn: record.deliveredTurn,
    message:
      record.message &&
      portableMessage(record.message, record.cwd, refs, remap),
    systemPayload,
    toolCallResult:
      type === 'tool_result'
        ? portableToolResult(record, refs, remap)
        : undefined,
    usageMetadata: record.usageMetadata,
    model: record.model,
    contextWindowSize: record.contextWindowSize,
  };
}

function sessionTitle(records: ChatRecord[], fallback: string): string {
  const custom = records.findLast(
    (record) => record.type === 'system' && record.subtype === 'custom_title',
  );
  if (custom)
    return (custom.systemPayload as CustomTitleRecordPayload).customTitle;
  const first = records.find(
    (record) => record.type === 'user' && !record.subtype,
  );
  if (!first) return fallback;
  const { displayText, parts } = projectUserTranscriptForDisplay(first);
  return (
    (displayText ?? parts.find((part) => part.text)?.text)
      ?.trim()
      .slice(0, 200) || fallback
  );
}

/** Select the native active branch, then either export it or bind it to a destination. */
export function preparePortableSession(
  jsonl: string,
  sourceSessionId: string,
  options?: PortableSessionTarget,
  fallbackTitle?: CustomTitleRecordPayload,
) {
  const sessionId = options?.sessionId ?? sourceSessionId;
  if (
    !SESSION_FILE_PATTERN.test(sourceSessionId + '.jsonl') ||
    !SESSION_FILE_PATTERN.test(sessionId + '.jsonl')
  )
    throw new Error('Invalid session ID.');
  const records = parseRecords(jsonl);
  const prepared = prepareTranscriptRecords(records);
  if (prepared.sessionId !== sourceSessionId || prepared.diagnostics.length) {
    throw new Error('Invalid or incomplete native session history.');
  }
  const active = prepared.records as ChatRecord[];
  const journal = portableArtifactJournal(records, active, sourceSessionId);
  const refs = new PortableArtifactReferences(
    journal.artifacts,
    sourceSessionId,
    options,
  );
  const cwd = options?.cwd ?? '.';
  const taskIds = new Map<string, string>();
  const taskIdFor = (id: string) => {
    if (typeof id !== 'string' || !id)
      throw new Error('Invalid background notification task ID.');
    const local = taskIds.get(id) ?? `portable-task-${taskIds.size}`;
    taskIds.set(id, local);
    return local;
  };
  const messages = active.map((record) =>
    portableRecord(record, sessionId, refs, cwd, taskIdFor),
  );
  // Let the native reader verify the Goal permit and result before replacing
  // the boundary with a tool-loop end that needs no Goal runtime state.
  if (active.some((record) => record.subtype === 'goal_turn_end')) {
    const reader = new SessionApiHistoryAccumulator();
    let resultIndex = -1;
    for (const [index, record] of active.entries()) {
      reader.add(record);
      if (
        record.type === 'tool_result' &&
        !isInternalCodeModeToolResult(record)
      )
        resultIndex = index;
      if (record.subtype !== 'goal_turn_end' || resultIndex < 0) continue;
      const payload = record.systemPayload;
      const id = payload && 'toolCallId' in payload && payload.toolCallId;
      if (
        id &&
        active[resultIndex]!.message?.parts?.some(
          (part) => part.functionResponse?.id === id,
        ) &&
        reader.getCompletedToolCallIds().includes(id)
      ) {
        const result = messages[resultIndex]!;
        result.subtype = 'tool_loop_end';
        result.toolCallResult ??= {};
        result.toolCallResult.callId = remapForkPromptId(
          id,
          sourceSessionId,
          sessionId,
        );
      }
    }
  }
  const history = buildApiHistoryFromConversation({ messages });
  if (!history.length || history[0]?.role !== 'user') {
    throw new Error('Session has no restorable model history.');
  }
  const calls = new Map<string, string | undefined>();
  for (const entry of history) {
    for (const { functionCall, functionResponse } of entry.parts ?? []) {
      if (functionCall?.id) calls.set(functionCall.id, functionCall.name);
      if (
        functionResponse?.id &&
        calls.get(functionResponse.id) !== functionResponse.name
      ) {
        throw new Error('Tool result has no corresponding call.');
      }
    }
  }
  // The native title reader uses the last physical rename, even when a
  // later rewind removed the turn that preceded that rename.
  const latestTitle = records.findLast(
    (r) => r.type === 'system' && r.subtype === 'custom_title',
  );
  if (latestTitle && !messages.some((m) => m.uuid === latestTitle.uuid)) {
    messages.push({
      ...portableRecord(latestTitle, sessionId, refs, cwd, taskIdFor),
      parentUuid: messages.at(-1)!.uuid,
    });
  }
  // Only the destination can provide registered files. Export a pathless inventory.
  const artifacts = options
    ? []
    : journal.artifacts.map((a) =>
        pick(
          a,
          'id',
          'title',
          'kind',
          'storage',
          'revision',
          'turnId',
          'turnAttributions',
          'toolCallId',
        ),
      );
  const remap = (id: string) =>
    remapForkPromptId(id, sourceSessionId, sessionId);
  const snapshot = options
    ? journal.artifacts.flatMap(({ id }) => {
        const file = options.restoredArtifacts?.get(id);
        if (!file) return [];
        return [
          {
            ...file,
            turnId: file.turnId && remap(file.turnId),
            toolCallId: file.toolCallId && remap(file.toolCallId),
            turnAttributions: file.turnAttributions?.map((entry) => ({
              ...entry,
              turnId: remap(entry.turnId),
              toolCallId: entry.toolCallId && remap(entry.toolCallId),
            })),
          },
        ];
      })
    : artifacts.map((a, index) => ({
        ...a,
        source: journal.artifacts[index]!.source,
        status: 'missing' as const,
        createdAt: journal.artifacts[index]!.createdAt,
        updatedAt: journal.artifacts[index]!.updatedAt,
        retention: 'restorable' as const,
        clientRetained: false,
      }));
  // The artifact journal is a side record. A later title must still point
  // at the last record on the active conversation branch.
  const tail = messages.at(-1)!;
  if (journal.last && snapshot.length) {
    messages.push({
      uuid: journal.last.uuid,
      parentUuid: tail.uuid,
      sessionId,
      timestamp: journal.last.timestamp,
      cwd: tail.cwd,
      version: tail.version,
      type: 'system',
      subtype: options ? 'session_artifact_event' : 'session_artifact_snapshot',
      systemPayload: {
        v: SESSION_ARTIFACT_PERSISTENCE_VERSION,
        sessionId,
        sequence: 1,
        recordedAt: journal.last.timestamp,
        // Register only files restored by the destination. A portable snapshot
        // alone cannot attest to the contents of a local workspace file.
        ...(options
          ? {
              changes: snapshot.map((artifact) => ({
                action: 'created' as const,
                artifactId: artifact.id,
                artifact,
                ...(artifact.storage === 'workspace' && {
                  workspaceContentRegisteredBy: 'import' as const,
                }),
              })),
            }
          : { artifacts: snapshot }),
      },
    });
  }
  // The native list reader checks only the head and tail. Restoring files can
  // put a long artifact event after the last rename, beyond either window.
  let anchorTitle: ChatRecord['systemPayload'] = latestTitle
    ? undefined
    : fallbackTitle;
  if (
    options &&
    latestTitle &&
    messages.at(-1)!.uuid !== latestTitle.uuid &&
    Buffer.byteLength(jsonl) > LITE_READ_BUF_SIZE
  ) {
    anchorTitle = messages.findLast(
      (m) => m.subtype === 'custom_title',
    )?.systemPayload;
  }
  if (anchorTitle) {
    // Retries must reproduce the same bytes, including the added record ID.
    const ids = new Set(records.map((r) => r.uuid));
    let index = records.length;
    while (ids.has('portable-title-' + index)) index++;
    messages.push({
      uuid: 'portable-title-' + index,
      parentUuid: tail.uuid,
      sessionId,
      timestamp: tail.timestamp,
      cwd: tail.cwd,
      version: tail.version,
      type: 'system',
      subtype: 'custom_title',
      systemPayload: anchorTitle,
    });
  }
  return {
    jsonl: messages.map((record) => JSON.stringify(record)).join('\n') + '\n',
    title: sessionTitle(messages, sourceSessionId),
    artifacts,
    // Local registrations only. The manifest and exported JSONL stay pathless.
    registeredArtifacts: journal.artifacts,
    ...(journal.incomplete && { artifactsIncomplete: true }),
  };
}
