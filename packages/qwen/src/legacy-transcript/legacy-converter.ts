/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSafeAbsolutePath } from './legacy-paths.js';
import { readLegacySession } from './legacy-reader.js';
import { mapLegacyToolInput, mapLegacyToolName } from './legacy-tool-map.js';
import type {
  HarnessContentBlock,
  HarnessEntryBase,
  HarnessTranscriptEntry,
  HarnessUsage,
  LegacyChatRecord,
  LegacyContent,
  LegacyPart,
  LegacyUsageMetadata,
  LegacyWorktreeSidecar,
  ParsedLegacySession,
  RecordedModel,
} from './types.js';

const ATTACHMENT_SYSTEM_SUBTYPES = new Set([
  'at_command',
  'memory_catalog_snapshot',
  'permission_context_snapshot',
  'omni_recall',
]);

function firstString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string') {
      return v;
    }
  }
  return '';
}

function normalizeIsoTimestamp(
  candidate: string | undefined,
  fallbackIso: string,
): string {
  if (candidate && Number.isFinite(Date.parse(candidate))) {
    return candidate;
  }
  return fallbackIso;
}

function convertUserParts(
  parts: readonly LegacyPart[] | undefined,
  fallbackDisplayText?: string,
): HarnessContentBlock[] {
  const blocks: HarnessContentBlock[] = [];
  for (const part of parts ?? []) {
    if (
      typeof part.text === 'string' &&
      part.text.length > 0 &&
      !part.thought
    ) {
      blocks.push({ type: 'text', text: part.text });
    } else if (
      part.inlineData &&
      typeof part.inlineData.mimeType === 'string' &&
      typeof part.inlineData.data === 'string'
    ) {
      blocks.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.inlineData.mimeType,
          data: part.inlineData.data,
        },
      });
    }
  }
  if (blocks.length === 0 && fallbackDisplayText) {
    blocks.push({ type: 'text', text: fallbackDisplayText });
  }
  return blocks;
}

function extractPlainTextFromBlocks(
  blocks: readonly HarnessContentBlock[],
): string {
  return blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

/**
 * Emits a complete Harness `NonNullableUsage` (`EMPTY_USAGE` shape) so
 * `SessionStatsService.hydrateFromMessages` never produces `NaN` for
 * `cache_read_input_tokens` or cache-hit rate.
 *
 * `cache_read_input_tokens` is a subset of `input_tokens`, never subtracted.
 */
function mapUsage(
  usage: LegacyUsageMetadata | undefined,
): HarnessUsage | undefined {
  if (!usage) return undefined;
  const input = usage.promptTokenCount ?? 0;
  const output = usage.candidatesTokenCount ?? 0;
  const cached = usage.cachedContentTokenCount ?? 0;
  if (input === 0 && output === 0 && cached === 0) {
    return undefined;
  }
  return {
    input_tokens: input,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached,
    output_tokens: output,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: 'standard',
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    inference_geo: '',
    iterations: [],
    speed: 'standard',
  };
}

function serializeFunctionResponse(
  response: Record<string, unknown> | undefined,
  toolCallResult: Record<string, unknown> | undefined,
): { content: string; isError: boolean } {
  const status = toolCallResult?.['status'];
  const isError =
    status === 'error' ||
    status === 'cancelled' ||
    Boolean(response && 'error' in response && response['error']);

  if (response) {
    if (typeof response['output'] === 'string') {
      return { content: response['output'], isError };
    }
    if (typeof response['error'] === 'string') {
      return { content: response['error'], isError: true };
    }
    try {
      return { content: JSON.stringify(response), isError };
    } catch {
      return { content: String(response), isError };
    }
  }

  if (toolCallResult && typeof toolCallResult['resultDisplay'] === 'string') {
    return { content: toolCallResult['resultDisplay'], isError };
  }

  return { content: '', isError };
}

function toolUseBlock(
  call: NonNullable<LegacyPart['functionCall']>,
  id: string,
): HarnessContentBlock {
  const input = call.args && typeof call.args === 'object' ? call.args : {};
  return {
    type: 'tool_use',
    id,
    name: mapLegacyToolName(call.name),
    input: mapLegacyToolInput(call.name, input),
  };
}

function toolResultBlock(
  callId: string,
  response: Record<string, unknown> | undefined,
  toolCallResult?: Record<string, unknown>,
): HarnessContentBlock {
  const { content, isError } = serializeFunctionResponse(
    response,
    toolCallResult,
  );
  return {
    type: 'tool_result',
    tool_use_id: callId,
    content,
    ...(isError ? { is_error: true } : {}),
  };
}

function extractSlashCommandOutputText(
  systemPayload: Record<string, unknown> | undefined,
): string {
  if (!systemPayload) return '';
  const items = systemPayload['outputHistoryItems'];
  if (Array.isArray(items)) {
    const parts: string[] = [];
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec['text'] === 'string' && rec['text'].trim()) {
        parts.push(rec['text']);
      } else if (typeof rec['content'] === 'string' && rec['content'].trim()) {
        parts.push(rec['content']);
      }
    }
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }
  if (typeof systemPayload['output'] === 'string') {
    return systemPayload['output'];
  }
  return '';
}

function buildValidWorktreeSession(
  worktree: LegacyWorktreeSidecar,
  sessionId: string,
): Record<string, unknown> | null {
  const name =
    typeof worktree.worktreeName === 'string' && worktree.worktreeName
      ? worktree.worktreeName
      : worktree.slug;
  if (
    !isSafeAbsolutePath(worktree.originalCwd) ||
    !isSafeAbsolutePath(worktree.worktreePath) ||
    typeof name !== 'string' ||
    name.length === 0
  ) {
    return null;
  }
  const result: Record<string, unknown> = {
    originalCwd: worktree.originalCwd,
    worktreePath: worktree.worktreePath,
    worktreeName: name,
    sessionId: worktree.sessionId || sessionId,
  };
  if (isSafeAbsolutePath(worktree.preEnterOriginalCwd)) {
    result['preEnterOriginalCwd'] = worktree.preEnterOriginalCwd;
  }
  if (isSafeAbsolutePath(worktree.worktreeCwd)) {
    result['worktreeCwd'] = worktree.worktreeCwd;
  }
  if (typeof worktree.worktreeBranch === 'string') {
    result['worktreeBranch'] = worktree.worktreeBranch;
  }
  if (typeof worktree.originalBranch === 'string') {
    result['originalBranch'] = worktree.originalBranch;
  }
  if (typeof worktree.originalHeadCommit === 'string') {
    result['originalHeadCommit'] = worktree.originalHeadCommit;
  }
  if (worktree.lifecycle === 'owner' || worktree.lifecycle === 'attached') {
    result['lifecycle'] = worktree.lifecycle;
  }
  if (typeof worktree.hookBased === 'boolean') {
    result['hookBased'] = worktree.hookBased;
  }
  if (typeof worktree.enteredExisting === 'boolean') {
    result['enteredExisting'] = worktree.enteredExisting;
  }
  return result;
}

function buildEntryBase(
  rec: LegacyChatRecord,
  parentUuid: string | null,
  fallbackCwd: string,
  fallbackIso: string,
): HarnessEntryBase {
  return {
    uuid: rec.uuid,
    parentUuid,
    isSidechain: Boolean(rec.isSidechain),
    userType: 'external',
    cwd: rec.cwd || fallbackCwd,
    sessionId: rec.sessionId,
    version: rec.version || 'legacy-migrated',
    timestamp: normalizeIsoTimestamp(rec.timestamp, fallbackIso),
    ...(rec.gitBranch ? { gitBranch: rec.gitBranch } : {}),
    ...(rec.promptId ? { promptId: rec.promptId } : {}),
    ...(rec.agentId ? { agentId: rec.agentId } : {}),
    ...(rec.agentName ? { agentName: rec.agentName } : {}),
    ...(rec.agentColor ? { agentColor: rec.agentColor } : {}),
    ...(rec.forkedFrom ? { forkedFrom: rec.forkedFrom } : {}),
  };
}

/**
 * Pure converter: transforms a parsed Legacy session into an ordered list of
 * Harness JSONL entries that pass `entry-codec.ts`'s `decodeTranscriptLine()`.
 */
export function convertLegacySession(
  parsed: ParsedLegacySession,
  options: {
    readonly fallbackCwd: string;
    readonly fallbackTimestampIso?: string;
    readonly deferModelRestore?: boolean;
  },
): HarnessTranscriptEntry[] {
  const sessionCwd = parsed.cwd || options.fallbackCwd;
  const fallbackIso = options.fallbackTimestampIso ?? new Date().toISOString();

  const entries: HarnessTranscriptEntry[] = [];
  let lastEmittedUuid: string | null = null;
  let lastRealPrompt: string | undefined;
  let sawRewind = false;

  const callToAssistantUuid = new Map<string, string>();
  const pendingCallsByToolName = new Map<
    string,
    Array<{ id: string; assistantUuid: string }>
  >();
  const promptIdToUserUuid = new Map<string, string>();

  const emitCompressedHistory = (
    boundaryRec: LegacyChatRecord,
    compressedHistory: readonly LegacyContent[],
    timestampIso: string,
  ) => {
    const pendingCalls = new Map<string, { name: string; uuid: string }>();
    for (let i = 0; i < compressedHistory.length; i++) {
      const contentItem = compressedHistory[i];
      const syntheticUuid = `${boundaryRec.uuid}-compact-${i}`;
      const isUserRole =
        contentItem.role !== 'model' && contentItem.role !== 'assistant';

      if (isUserRole) {
        let sourceToolAssistantUUID: string | undefined;
        const blocks = (contentItem.parts ?? []).flatMap((part) => {
          if (!part.functionResponse) return convertUserParts([part]);
          const { id, name, response } = part.functionResponse;
          const callId =
            id || [...pendingCalls].find(([, call]) => call.name === name)?.[0];
          if (!callId) return [];
          const call = pendingCalls.get(callId);
          if (!call) return [];
          pendingCalls.delete(callId);
          sourceToolAssistantUUID ??= call.uuid;
          return [toolResultBlock(callId, response)];
        });
        if (blocks.length === 0) continue;
        entries.push({
          uuid: syntheticUuid,
          parentUuid: lastEmittedUuid,
          isSidechain: false,
          userType: 'external',
          cwd: boundaryRec.cwd || sessionCwd,
          sessionId: parsed.sessionId,
          version: boundaryRec.version || 'legacy-migrated',
          timestamp: timestampIso,
          ...(i === 0 ? { isCompactSummary: true } : {}),
          type: 'user',
          ...(sourceToolAssistantUUID ? { sourceToolAssistantUUID } : {}),
          message: { role: 'user', content: blocks },
        });
        lastEmittedUuid = syntheticUuid;
      } else {
        const blocks: HarnessContentBlock[] = [];
        for (const [partIndex, p] of (contentItem.parts ?? []).entries()) {
          if (p.thought && typeof p.text === 'string' && p.text.length > 0) {
            blocks.push({ type: 'thinking', thinking: p.text, signature: '' });
          } else if (typeof p.text === 'string' && p.text.length > 0) {
            blocks.push({ type: 'text', text: p.text });
          } else if (
            p.functionCall &&
            typeof p.functionCall.name === 'string'
          ) {
            const id =
              p.functionCall.id || `legacy_call_${syntheticUuid}_${partIndex}`;
            pendingCalls.set(id, {
              name: p.functionCall.name,
              uuid: syntheticUuid,
            });
            blocks.push(toolUseBlock(p.functionCall, id));
          }
        }
        if (blocks.length === 0) continue;
        entries.push({
          uuid: syntheticUuid,
          parentUuid: lastEmittedUuid,
          isSidechain: false,
          userType: 'external',
          cwd: boundaryRec.cwd || sessionCwd,
          sessionId: parsed.sessionId,
          version: boundaryRec.version || 'legacy-migrated',
          timestamp: timestampIso,
          type: 'assistant',
          message: {
            id: `msg_legacy_${syntheticUuid}`,
            type: 'message',
            role: 'assistant',
            model: parsed.model?.modelId ?? 'unknown',
            stop_reason: blocks.some((block) => block.type === 'tool_use')
              ? 'tool_use'
              : 'end_turn',
            stop_sequence: null,
            content: blocks,
            container: null,
            context_management: null,
          },
        });
        lastEmittedUuid = syntheticUuid;
      }
    }
  };

  for (const rec of parsed.activeChain) {
    const timestampIso = normalizeIsoTimestamp(rec.timestamp, fallbackIso);

    if (rec.type === 'user') {
      // Undelivered notifications omit `deliveredTurn` (only delivered turns
      // persist `deliveredTurn: true`), so drop any notification without `true`.
      if (rec.subtype === 'notification' && rec.deliveredTurn !== true) {
        continue;
      }
      const isInjectedMeta =
        rec.subtype === 'notification' ||
        rec.subtype === 'cron' ||
        rec.subtype === 'mid_turn_user_message' ||
        rec.subtype === 'agent_message' ||
        rec.subtype === 'agent_mention';

      const displayText =
        typeof rec.systemPayload?.['displayText'] === 'string'
          ? rec.systemPayload['displayText']
          : undefined;
      const blocks = convertUserParts(rec.message?.parts, displayText);
      if (blocks.length === 0) {
        continue;
      }

      const base = buildEntryBase(
        rec,
        lastEmittedUuid,
        sessionCwd,
        fallbackIso,
      );
      entries.push({
        ...base,
        ...(isInjectedMeta ? { isMeta: true } : {}),
        type: 'user',
        message: { role: 'user', content: blocks },
      });
      lastEmittedUuid = rec.uuid;

      if (rec.promptId) {
        promptIdToUserUuid.set(rec.promptId, rec.uuid);
      }
      if (!isInjectedMeta && !rec.isSidechain) {
        const plain = extractPlainTextFromBlocks(blocks);
        if (plain) {
          lastRealPrompt = plain;
        }
      }
      continue;
    }

    if (rec.type === 'assistant') {
      const blocks: HarnessContentBlock[] = [];
      let hasToolUse = false;
      const parts = rec.message?.parts ?? [];
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i];
        if (p.thought && typeof p.text === 'string' && p.text.length > 0) {
          // Strip thought signature so cross-provider resume never fails validation.
          blocks.push({ type: 'thinking', thinking: p.text, signature: '' });
        } else if (typeof p.text === 'string' && p.text.length > 0) {
          blocks.push({ type: 'text', text: p.text });
        } else if (p.functionCall && typeof p.functionCall.name === 'string') {
          hasToolUse = true;
          const callId = p.functionCall.id || `legacy_call_${rec.uuid}_${i}`;
          callToAssistantUuid.set(callId, rec.uuid);
          const queue = pendingCallsByToolName.get(p.functionCall.name) ?? [];
          queue.push({ id: callId, assistantUuid: rec.uuid });
          pendingCallsByToolName.set(p.functionCall.name, queue);

          blocks.push(toolUseBlock(p.functionCall, callId));
        }
      }
      if (blocks.length === 0) {
        continue;
      }

      const base = buildEntryBase(
        rec,
        lastEmittedUuid,
        sessionCwd,
        fallbackIso,
      );
      const usage = mapUsage(rec.usageMetadata);
      entries.push({
        ...base,
        type: 'assistant',
        message: {
          id: `msg_legacy_${rec.uuid}`,
          type: 'message',
          role: 'assistant',
          model:
            rec.model ??
            rec.executionContext?.modelId ??
            parsed.model?.modelId ??
            'unknown',
          stop_reason: hasToolUse ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          content: blocks,
          ...(usage ? { usage } : {}),
          container: null,
          context_management: null,
        },
      });
      lastEmittedUuid = rec.uuid;
      continue;
    }

    if (rec.type === 'tool_result') {
      if (
        rec.subtype === 'code_mode_tool_result' ||
        rec.subtype === 'tool_loop_end'
      ) {
        continue;
      }
      const blocks: HarnessContentBlock[] = [];
      let sourceToolAssistantUUID: string | undefined;

      for (const p of rec.message?.parts ?? []) {
        if (!p.functionResponse) continue;
        let callId =
          p.functionResponse.id ??
          (typeof rec.toolCallResult?.['callId'] === 'string'
            ? rec.toolCallResult['callId']
            : undefined);

        if (!callId && p.functionResponse.name) {
          const queue = pendingCallsByToolName.get(p.functionResponse.name);
          const popped = queue?.shift();
          if (popped) {
            callId = popped.id;
            sourceToolAssistantUUID = popped.assistantUuid;
          }
        }
        if (!callId) {
          callId = `legacy_result_${rec.uuid}`;
        }
        if (!sourceToolAssistantUUID) {
          sourceToolAssistantUUID = callToAssistantUuid.get(callId);
        }

        blocks.push(
          toolResultBlock(
            callId,
            p.functionResponse.response,
            rec.toolCallResult,
          ),
        );
      }

      if (blocks.length === 0 && rec.toolCallResult) {
        const callId =
          typeof rec.toolCallResult['callId'] === 'string'
            ? rec.toolCallResult['callId']
            : `legacy_result_${rec.uuid}`;
        sourceToolAssistantUUID = callToAssistantUuid.get(callId);
        blocks.push(toolResultBlock(callId, undefined, rec.toolCallResult));
      }

      if (blocks.length === 0) {
        continue;
      }

      const base = buildEntryBase(
        rec,
        lastEmittedUuid,
        sessionCwd,
        fallbackIso,
      );
      entries.push({
        ...base,
        type: 'user',
        ...(sourceToolAssistantUUID ? { sourceToolAssistantUUID } : {}),
        ...(rec.toolCallResult ? { toolUseResult: rec.toolCallResult } : {}),
        message: { role: 'user', content: blocks },
      });
      lastEmittedUuid = rec.uuid;
      continue;
    }

    if (rec.type === 'system') {
      if (rec.subtype === 'rewind') {
        sawRewind = true;
        continue;
      }

      if (rec.subtype === 'chat_compression') {
        // Real `ChatCompressionRecordPayload` nests metrics under `systemPayload.info`.
        const info = rec.systemPayload?.['info'] as
          | Record<string, unknown>
          | undefined;
        const preTokens =
          typeof info?.['originalTokenCount'] === 'number'
            ? info['originalTokenCount']
            : 0;
        const postTokens =
          typeof info?.['newTokenCount'] === 'number'
            ? info['newTokenCount']
            : undefined;
        const trigger: 'manual' | 'auto' =
          info?.['triggerReason'] === 'manual' ? 'manual' : 'auto';

        const base = buildEntryBase(rec, null, sessionCwd, fallbackIso);
        entries.push({
          ...base,
          parentUuid: null,
          logicalParentUuid: lastEmittedUuid,
          type: 'system',
          subtype: 'compact_boundary',
          content: 'Conversation compacted',
          level: 'info',
          compactMetadata: {
            trigger,
            preTokens,
            ...(postTokens !== undefined ? { postTokens } : {}),
          },
        });
        lastEmittedUuid = rec.uuid;

        const compressedHistory = rec.systemPayload?.['compressedHistory'];
        if (Array.isArray(compressedHistory) && compressedHistory.length > 0) {
          emitCompressedHistory(
            rec,
            compressedHistory as LegacyContent[],
            timestampIso,
          );
        }
        continue;
      }

      if (rec.subtype === 'slash_command') {
        const phase = rec.systemPayload?.['phase'];
        const hiddenInvocation =
          rec.systemPayload?.['hiddenInvocation'] === true;
        const rawCommand = firstString(
          rec.systemPayload?.['rawCommand'],
          rec.systemPayload?.['command'],
        );

        if (phase === 'invocation') {
          if (!hiddenInvocation && rawCommand) {
            const base = buildEntryBase(
              rec,
              lastEmittedUuid,
              sessionCwd,
              fallbackIso,
            );
            entries.push({
              ...base,
              type: 'system',
              subtype: 'local_command',
              content: rawCommand,
              level: 'info',
            });
            lastEmittedUuid = rec.uuid;
          }
          continue;
        }

        if (phase === 'result') {
          const output = extractSlashCommandOutputText(rec.systemPayload);
          if (output) {
            const base = buildEntryBase(
              rec,
              lastEmittedUuid,
              sessionCwd,
              fallbackIso,
            );
            entries.push({
              ...base,
              type: 'system',
              subtype: 'local_command_output',
              content: output,
              level: 'info',
            });
            lastEmittedUuid = rec.uuid;
          }
          continue;
        }

        // Legacy fallback when `phase` is absent.
        const output = extractSlashCommandOutputText(rec.systemPayload);
        if (rawCommand && !hiddenInvocation) {
          const base = buildEntryBase(
            rec,
            lastEmittedUuid,
            sessionCwd,
            fallbackIso,
          );
          entries.push({
            ...base,
            type: 'system',
            subtype: 'local_command',
            content: rawCommand,
            level: 'info',
          });
          lastEmittedUuid = rec.uuid;
        }
        if (output) {
          const outUuid = rawCommand ? `${rec.uuid}-out` : rec.uuid;
          const base = buildEntryBase(
            { ...rec, uuid: outUuid },
            lastEmittedUuid,
            sessionCwd,
            fallbackIso,
          );
          entries.push({
            ...base,
            type: 'system',
            subtype: 'local_command_output',
            content: output,
            level: 'info',
          });
          lastEmittedUuid = outUuid;
        }
        continue;
      }

      if (rec.subtype === 'session_approval_mode') {
        const mode = firstString(
          rec.systemPayload?.['approvalMode'],
          rec.systemPayload?.['mode'],
        );
        if (mode) {
          const base = buildEntryBase(
            rec,
            lastEmittedUuid,
            sessionCwd,
            fallbackIso,
          );
          entries.push({
            ...base,
            type: 'system',
            subtype: 'session_state_changed',
            content: `Approval mode: ${mode}`,
            level: 'info',
          });
          lastEmittedUuid = rec.uuid;
        }
        continue;
      }

      if (rec.subtype && ATTACHMENT_SYSTEM_SUBTYPES.has(rec.subtype)) {
        const base = buildEntryBase(
          rec,
          lastEmittedUuid,
          sessionCwd,
          fallbackIso,
        );
        entries.push({
          ...base,
          type: 'attachment',
          attachment: {
            type: rec.subtype,
            ...(rec.systemPayload ?? {}),
            ...(rec.message ? { message: rec.message } : {}),
          },
        });
        lastEmittedUuid = rec.uuid;
        continue;
      }

      continue;
    }
  }

  // Emit file-history-snapshot entries mapped via promptId -> user.uuid.
  for (const snap of parsed.fileHistorySnapshots) {
    const messageId = promptIdToUserUuid.get(snap.promptId);
    if (!messageId) {
      continue;
    }
    const trackedFileBackups: Record<
      string,
      {
        backupFileName: string | null;
        captureFailed?: true;
        version: number;
        backupTime: string;
      }
    > = {};
    for (const [fileKey, backup] of Object.entries(snap.trackedFileBackups)) {
      if (backup.failed) {
        trackedFileBackups[fileKey] = {
          backupFileName: backup.backupFileName ?? `failed-${backup.version}`,
          captureFailed: true,
          version: backup.version,
          backupTime: backup.backupTime,
        };
      } else {
        trackedFileBackups[fileKey] = {
          backupFileName: backup.backupFileName,
          version: backup.version,
          backupTime: backup.backupTime,
        };
      }
    }
    entries.push({
      type: 'file-history-snapshot',
      messageId,
      snapshot: {
        messageId,
        trackedFileBackups,
        timestamp: normalizeIsoTimestamp(snap.timestamp, fallbackIso),
        cwd: sessionCwd,
      },
      isSnapshotUpdate: false,
    });
  }

  // Tail metadata entries (fast-read within last 64 KiB by Harness).
  if (parsed.title) {
    if (parsed.title.source === 'auto') {
      entries.push({
        type: 'ai-title',
        sessionId: parsed.sessionId,
        aiTitle: parsed.title.text,
      });
    } else {
      entries.push({
        type: 'custom-title',
        sessionId: parsed.sessionId,
        customTitle: parsed.title.text,
      });
    }
  }

  if (lastRealPrompt) {
    entries.push({
      type: 'last-prompt',
      sessionId: parsed.sessionId,
      lastPrompt: lastRealPrompt,
    });
  }

  if (parsed.model && !options.deferModelRestore) {
    entries.push({
      type: 'runtime-config',
      sessionId: parsed.sessionId,
      ...(parsed.model.modelId ? { model: parsed.model.modelId } : {}),
      ...(parsed.model.contextWindow
        ? { contextWindow: parsed.model.contextWindow }
        : {}),
      timestamp: parsed.model.timestampMs,
    });
  }

  if (parsed.workflowMode) {
    entries.push({
      type: 'mode',
      sessionId: parsed.sessionId,
      mode: parsed.workflowMode,
    });
  }

  if (parsed.worktree) {
    const validWorktree = buildValidWorktreeSession(
      parsed.worktree,
      parsed.sessionId,
    );
    if (validWorktree) {
      entries.push({
        type: 'worktree-state',
        sessionId: parsed.sessionId,
        worktreeSession: validWorktree,
      });
    }
  }

  if (parsed.endedAtRewind) {
    entries.push({
      type: 'active-leaf',
      sessionId: parsed.sessionId,
      leafUuid: lastEmittedUuid,
      explicit: true,
      rewound: true,
      timestamp: parsed.rewindTimestampMs ?? Date.parse(fallbackIso),
    });
  } else if (sawRewind && lastEmittedUuid) {
    entries.push({
      type: 'active-leaf',
      sessionId: parsed.sessionId,
      leafUuid: lastEmittedUuid,
      explicit: false,
      timestamp: Date.parse(fallbackIso),
    });
  }

  if (options.deferModelRestore && entries.length > 0) {
    // An empty runtime model keeps the startup model and stops the kernel
    // from treating the last assistant's legacy model name as a model key.
    entries.push({
      type: 'runtime-config',
      sessionId: parsed.sessionId,
      model: '',
      timestamp: Date.parse(fallbackIso),
    });
  }

  return entries;
}

function writeEntriesAtomically(
  entries: readonly HarnessTranscriptEntry[],
  dstPath: string,
  sourceStat: fs.Stats,
): void {
  const dstDir = path.dirname(dstPath);
  fs.mkdirSync(dstDir, { recursive: true });
  const baseName = path.basename(dstPath, '.jsonl');
  const tmpPath = path.join(
    dstDir,
    `.${baseName}.migrating.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );

  try {
    const payload = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    fs.writeFileSync(tmpPath, payload, 'utf8');
    fs.utimesSync(tmpPath, sourceStat.atime, sourceStat.mtime);
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

function migrateSubagentsIfPresent(
  legacySubagentsRoot: string,
  harnessProjectDir: string,
  sessionId: string,
  fallbackCwd: string,
): void {
  const srcSubDir = path.join(legacySubagentsRoot, sessionId);
  if (!fs.existsSync(srcSubDir)) {
    return;
  }
  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(srcSubDir, { withFileTypes: true });
  } catch {
    return;
  }

  const dstSubDir = path.join(harnessProjectDir, sessionId, 'subagents');
  for (const dirent of dirEntries) {
    if (!dirent.isFile()) continue;
    const name = dirent.name;
    const srcPath = path.join(srcSubDir, name);
    const dstPath = path.join(dstSubDir, name);
    if (fs.existsSync(dstPath)) continue;

    if (name.endsWith('.jsonl')) {
      try {
        const stat = fs.statSync(srcPath);
        const parsed = readLegacySession(srcPath, {
          sessionId,
          fallbackMtimeMs: stat.mtimeMs,
        });
        if (!parsed) continue;
        const entries = convertLegacySession(parsed, {
          fallbackCwd,
          fallbackTimestampIso: stat.mtime.toISOString(),
        });
        if (entries.length === 0) continue;
        writeEntriesAtomically(entries, dstPath, stat);
      } catch {
        // Best-effort subagent migration.
      }
    } else if (name.endsWith('.meta.json')) {
      try {
        fs.mkdirSync(dstSubDir, { recursive: true });
        fs.copyFileSync(srcPath, dstPath);
      } catch {
        // Best-effort metadata copy.
      }
    }
  }
}

export interface MaterializeResult {
  readonly status:
    | 'migrated'
    | 'skipped-exists'
    | 'skipped-empty'
    | 'skipped-managed';
  readonly entryCount: number;
  /** Set for `migrated`. */
  readonly recordedModel?: RecordedModel;
}

/**
 * Materializes one Legacy `<sessionId>.jsonl` into the Harness directory
 * without touching the original file. Preserves source `mtime` for sorting.
 *
 * Even when the main file already exists (`skipped-exists`), runs the
 * idempotent subagent pass so transient subagent failures self-heal on retry.
 */
export function materializeLegacySession(options: {
  readonly sessionId: string;
  readonly srcPath: string;
  readonly dstPath: string;
  readonly legacyChatsDir: string;
  readonly legacySubagentsDir?: string;
  readonly harnessProjectDir: string;
  readonly fallbackCwd: string;
  /**
   * For a caller that selects the model itself. A 0.x model id can equal the
   * kernel's `<provider>/<model>` of another service, as `openai/gpt-4o` does.
   */
  readonly deferModelRestore?: boolean;
}): MaterializeResult {
  if (fs.existsSync(options.dstPath)) {
    if (options.legacySubagentsDir) {
      migrateSubagentsIfPresent(
        options.legacySubagentsDir,
        options.harnessProjectDir,
        options.sessionId,
        options.fallbackCwd,
      );
    }
    return { status: 'skipped-exists', entryCount: 0 };
  }

  const srcStat = fs.statSync(options.srcPath);
  const parsed = readLegacySession(options.srcPath, {
    sessionId: options.sessionId,
    sidecarDir: options.legacyChatsDir,
    fallbackMtimeMs: srcStat.mtimeMs,
  });
  if (!parsed) {
    return { status: 'skipped-managed', entryCount: 0 };
  }

  const entries = convertLegacySession(parsed, {
    fallbackCwd: options.fallbackCwd,
    fallbackTimestampIso: srcStat.mtime.toISOString(),
    deferModelRestore: options.deferModelRestore,
  });
  if (entries.length === 0) {
    return { status: 'skipped-empty', entryCount: 0 };
  }

  writeEntriesAtomically(entries, options.dstPath, srcStat);

  if (options.legacySubagentsDir) {
    migrateSubagentsIfPresent(
      options.legacySubagentsDir,
      options.harnessProjectDir,
      options.sessionId,
      parsed.cwd || options.fallbackCwd,
    );
  }

  return {
    status: 'migrated',
    entryCount: entries.length,
    recordedModel: parsed.recordedModel,
  };
}
