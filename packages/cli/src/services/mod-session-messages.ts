/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type {
  BackgroundNotificationDeliveryRecordPayload,
  ChatRecord,
  MidTurnUserMessageRecordPayload,
  NotificationRecordPayload,
  SlashCommandRecordPayload,
} from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { isCompletedLocalSlashCommandInput } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { isInternalCodeModeToolResult } from '@qwen-code/qwen-code-core/transcriptRecords';
import {
  REFERENCED_FILES_HEADER,
  REFERENCED_FILES_TERMINATOR,
} from '@qwen-code/qwen-code-core/tools/readManyFiles.js';
import {
  MOD_MAX_BYTES,
  type ModMessagesRange,
  type ModSessionMessage,
  type ModToolUse,
} from '@qwen-code/qwen-code-core/mods/types.js';

const MAX_ROWS = 4096;
const MAX_STRING = 8192;
// Room for the envelope the rows travel in to the Mod.
const MAX_REPLY_BYTES = MOD_MAX_BYTES - 4096;

const cut = (value: string, limit: number) =>
  value.length <= limit
    ? value
    : `${value.slice(0, limit)}… (${value.length - limit} more characters)`;

function cutStrings(value: unknown, limit: number): unknown {
  if (typeof value === 'string') return cut(value, limit);
  if (Array.isArray(value)) return value.map((item) => cutStrings(item, limit));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        cutStrings(item, limit),
      ]),
    );
  return value;
}

const size = (row: ModSessionMessage) =>
  Buffer.byteLength(JSON.stringify(row)) + 1;

// A row too large for a read on its own is cut harder, at the last down to
// its role and the start of its text, so every read answers a row.
function shrink(row: ModSessionMessage): ModSessionMessage {
  for (const limit of [1024, 128]) {
    const kept = cutStrings(row, limit) as ModSessionMessage;
    if (2 + size(kept) <= MAX_REPLY_BYTES) return kept;
  }
  return {
    role: row.role,
    text: cut(row.text, 128),
    toolUses: [],
    ...(row.uuid !== undefined && { uuid: row.uuid }),
  };
}

const textOf = (parts: Part[]) =>
  parts
    .filter((part) => typeof part.text === 'string' && !part.thought)
    .map((part) => part.text)
    .join('');

function userTextOf(parts: Part[], record: ChatRecord): string {
  const midTurn =
    record.subtype === 'mid_turn_user_message'
      ? (record.systemPayload as MidTurnUserMessageRecordPayload | undefined)
      : undefined;
  const displayText =
    typeof midTurn?.displayText === 'string' ? midTurn.displayText : undefined;
  const prompt = parts[0]?.text;
  if (
    record.subtype === 'mid_turn_user_message' &&
    midTurn?.hasInlineTextAttachment !== false &&
    prompt
  ) {
    // ACP puts the @URI in the prompt and the expanded file in a separate part.
    parts = parts.filter(({ text }, index) => {
      if (index === 0 || !text) return true;
      const uri = text.match(/^File: ([^\n]+)\n/)?.[1];
      return (
        !uri ||
        !prompt.includes(`@${uri}`) ||
        (midTurn?.hasInlineTextAttachment === undefined &&
          displayText?.includes(text.trim()) === true)
      );
    });
  }
  if (midTurn?.hasReferencedFileExpansion === false) return textOf(parts);
  const start = parts.findIndex(
    (part) => part.text === REFERENCED_FILES_HEADER,
  );
  if (start === -1) return textOf(parts);
  // ACP can put the typed prompt after the attachment block.
  const end = parts.findLastIndex(
    (part) => part.text === REFERENCED_FILES_TERMINATOR,
  );
  if (end <= start) return textOf(parts);
  if (
    midTurn?.hasReferencedFileExpansion === undefined &&
    displayText?.includes(
      parts
        .slice(start, end + 1)
        .map((part) => part.text)
        .join('\n')
        .trim(),
    )
  ) {
    return textOf(parts);
  }
  return textOf([...parts.slice(0, start), ...parts.slice(end + 1)]);
}

function isLocalCommandInput(
  input: ChatRecord | undefined,
  result: ChatRecord,
): boolean {
  if (input?.type !== 'user' || input.subtype !== undefined) return false;
  if (result.subtype === 'session_clear')
    return result.promptId !== undefined && result.promptId === input.promptId;
  if (result.promptId !== undefined && result.promptId !== input.promptId)
    return false;

  const message = input.message;
  const parts = message?.parts ?? [];
  // ACP stores uploaded text-file references before the raw command.
  if (
    message &&
    parts.length > 1 &&
    parts
      .slice(0, -1)
      .every(
        ({ text }) =>
          text?.startsWith('File: attachment:///') &&
          text.includes('\nFull text is stored at '),
      )
  ) {
    input = { ...input, message: { ...message, parts: parts.slice(-1) } };
  }
  return isCompletedLocalSlashCommandInput(input, result);
}

// Extract the error or output text from the recorded tool response.
function answer(
  response: Record<string, unknown> | undefined,
  failed: boolean,
) {
  const error = response?.['error'];
  const read = error ?? response?.['output'] ?? response ?? '';
  return {
    text: typeof read === 'string' ? read : JSON.stringify(read),
    isError: failed || error !== undefined,
  };
}

/**
 * The main conversation's recorded rows, oldest first, with tool results as
 * user rows. A read keeps the newest rows that fit one message to the Mod.
 * With `after`, it keeps the oldest after that row. Each string is cut to
 * 8192 characters.
 */
export function transcriptRows(
  records: readonly ChatRecord[],
  range: ModMessagesRange,
): ModSessionMessage[] | { deny: string } {
  const localCommandPromptIds = new Set<string>();
  for (const record of records) {
    if (
      record.type !== 'system' ||
      record.subtype !== 'slash_command' ||
      record.promptId === undefined
    )
      continue;
    const result = record.systemPayload as
      | SlashCommandRecordPayload
      | undefined;
    if (result?.phase === 'result' && result.sentToModel === false)
      localCommandPromptIds.add(record.promptId);
  }
  const rows: ModSessionMessage[] = [];
  const uses = new Map<string, ModToolUse>();
  const pendingNotifications = new Map<string, ChatRecord>();
  let previous: ChatRecord | undefined;
  for (let record of records) {
    if (record.notificationAwaitingDelivery) {
      const payload = record.systemPayload as
        | NotificationRecordPayload
        | undefined;
      const taskId = payload?.backgroundTask?.taskId;
      if (taskId) pendingNotifications.set(taskId, record);
      continue;
    }
    if (record.subtype === 'background_notification_delivery') {
      const payload = record.systemPayload as
        | BackgroundNotificationDeliveryRecordPayload
        | undefined;
      const taskId = payload?.taskId;
      if (!taskId) continue;
      const notification = pendingNotifications.get(taskId);
      if (!notification) continue;
      pendingNotifications.delete(taskId);
      // Publish at delivery so a follower can read it from its current cursor.
      record = { ...notification, uuid: record.uuid };
    }
    if (record.type === 'system') {
      if (
        record.subtype === 'slash_command' ||
        record.subtype === 'session_clear'
      ) {
        if (isLocalCommandInput(previous, record)) rows.pop();
        if (previous?.type === 'user') previous = undefined;
      }
      continue;
    }
    if (
      !record.message ||
      record.subtype === 'realtime_message' ||
      isInternalCodeModeToolResult(record) ||
      (record.type === 'user' &&
        record.subtype === undefined &&
        record.promptId !== undefined &&
        localCommandPromptIds.has(record.promptId))
    )
      continue;
    previous = record;
    const parts = record.message.parts ?? [];
    const row: ModSessionMessage = {
      role: record.type === 'assistant' ? 'assistant' : 'user',
      text: record.type === 'user' ? userTextOf(parts, record) : textOf(parts),
      toolUses: [],
      uuid: record.uuid,
    };
    for (const part of parts) {
      const call = part.functionCall;
      if (call && row.role === 'assistant') {
        const use: ModToolUse = {
          tool_use_id: call.id ?? '',
          tool: call.name ?? '',
          input: call.args ?? {},
        };
        row.toolUses.push(use);
        if (call.id) uses.set(call.id, use);
      }
      const response = part.functionResponse;
      if (response) {
        const result = record.toolCallResult;
        const failed =
          (result?.status === 'error' || Boolean(result?.error)) &&
          (result?.callId === undefined || result.callId === response.id);
        const { text, isError } = answer(response.response, failed);
        const id = response.id ?? '';
        (row.toolResults ??= []).push({ tool_use_id: id, text, isError });
        const use = uses.get(id);
        if (use) {
          use.text = text;
          if (isError) use.isError = true;
        }
      }
    }
    rows.push(row);
  }

  let picked: ModSessionMessage[];
  if (range.after !== undefined) {
    const at = rows.findIndex((row) => row.uuid === range.after);
    if (at < 0) return { deny: `No row ${range.after} to read on from.` };
    picked = rows.slice(at + 1, at + 1 + MAX_ROWS);
  } else picked = rows.slice(-(range.last ?? MAX_ROWS));
  const ranged = range.last !== undefined || range.after !== undefined;
  const fitted: ModSessionMessage[] = [];
  let bytes = 2;
  for (const row of range.after !== undefined ? picked : picked.reverse()) {
    if (!ranged) delete row.uuid;
    let kept = cutStrings(row, MAX_STRING) as ModSessionMessage;
    if (!fitted.length && bytes + size(kept) > MAX_REPLY_BYTES)
      kept = shrink(row);
    bytes += size(kept);
    if (bytes > MAX_REPLY_BYTES) break;
    fitted.push(kept);
  }
  return range.after !== undefined ? fitted : fitted.reverse();
}
