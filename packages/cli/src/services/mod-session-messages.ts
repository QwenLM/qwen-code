/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part } from '@google/genai';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { modDeferredTarget } from '@qwen-code/qwen-code-core/mods/tool-execution.js';
import {
  ToolNames,
  canonicalToolName,
} from '@qwen-code/qwen-code-core/tools/tool-names.js';
import type { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import {
  hasSerializedSdkContentBlock,
  isInternalCodeModeToolResult,
  isUserPromptSubmitContextPartText,
} from '@qwen-code/qwen-code-core/utils/transcript-records.js';
import {
  MOD_MAX_BYTES,
  MOD_MAX_DEPTH,
  MOD_MAX_MESSAGE_ROWS,
  type ModMessagesRange,
  type ModSessionMessage,
  type ModToolUse,
} from '@qwen-code/qwen-code-core/mods/types.js';

const MAX_STRING = 8192;
// Room for the envelope the rows travel in to the Mod.
const MAX_REPLY_BYTES = MOD_MAX_BYTES - 4096;

const cut = (value: string, limit: number) =>
  value.length <= limit
    ? value
    : `${value.slice(0, limit)}… (${value.length - limit} more characters)`;

function fitValue(value: unknown, limit: number, depth = 0): unknown {
  if (typeof value === 'string') return cut(value, limit);
  if (value === null || typeof value !== 'object') return value;
  // As with live tool results, leave room for the envelopes used by hooks.
  if (depth >= MOD_MAX_DEPTH / 2) return '… (nested value omitted)';
  const fitChild = (item: unknown) => fitValue(item, limit, depth + 1);
  if (Array.isArray(value)) return value.map(fitChild);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, fitChild(item)]),
  );
}

const size = (row: ModSessionMessage) =>
  Buffer.byteLength(JSON.stringify(row)) + 1;

// A row too large for a read on its own is cut harder, at the last down to
// its role and the start of its text, so every read answers a row.
function shrink(row: ModSessionMessage): ModSessionMessage {
  for (const limit of [1024, 128]) {
    const kept = fitValue(row, limit) as ModSessionMessage;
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

function userText(record: ChatRecord, parts: Part[]): string {
  const payload =
    typeof record.systemPayload === 'object' ? record.systemPayload : undefined;
  const display =
    payload && 'displayText' in payload ? payload.displayText : undefined;
  if (
    typeof display === 'string' &&
    (record.subtype === 'mid_turn_user_message' ||
      (payload &&
        'displayTextSource' in payload &&
        payload.displayTextSource === 'submitted-text'))
  )
    return display;
  if (typeof display === 'string') {
    if (hasSerializedSdkContentBlock(display)) return '';
    if (
      payload &&
      'displayTextIsSubmitted' in payload &&
      payload.displayTextIsSubmitted
    )
      return display;
  }
  const textParts = parts.flatMap((part) =>
    typeof part.text === 'string' && !part.thought ? [part.text] : [],
  );
  const last = textParts.at(-1);
  if (last !== undefined && isUserPromptSubmitContextPartText(last)) {
    if (typeof display === 'string' && display === textParts.join(''))
      return '';
    textParts.pop();
  }
  if (typeof display === 'string') {
    // Older hook records could use the expanded request as their display text.
    // A display string assembled from those same parts proves no authorship.
    if (textParts.length > 1 && display === textParts.join('')) return '';
    return display;
  }
  // An old multipart prompt can mix user text with unmarked hook or file
  // contents. Its row still anchors pagination when its text is ambiguous.
  const onlyText = textParts.length === 1 ? textParts[0] : '';
  return hasSerializedSdkContentBlock(onlyText) ? '' : onlyText;
}

// What the model read of a tool's answer: its output, or its error.
function answer(response: Record<string, unknown> | undefined) {
  const error = response?.['error'];
  const read = error ?? response?.['output'] ?? response ?? '';
  return {
    text: typeof read === 'string' ? read : JSON.stringify(read),
    isError: error !== undefined,
  };
}

/**
 * The main conversation's rows, oldest first: one per record the model's
 * history is built from, a tool result read as the user message that carries
 * it. A read keeps the newest rows that fit one message to the Mod, or with
 * `after` the oldest after that row; each string is cut to 8192 characters.
 */
export function transcriptRows(
  records: readonly ChatRecord[],
  range: ModMessagesRange,
  getRegistry?: () => Pick<
    ToolRegistry,
    'getAllToolNames' | 'isDeferredAndHidden'
  >,
): ModSessionMessage[] | { deny: string } {
  const rows: ModSessionMessage[] = [];
  const uses = new Map<string, ModToolUse>();
  for (const record of records) {
    if (
      !['user', 'assistant', 'tool_result'].includes(record.type) ||
      !record.message ||
      record.subtype === 'realtime_message' ||
      record.subtype === 'goal_runtime' ||
      isInternalCodeModeToolResult(record)
    )
      continue;
    const parts = record.message.parts ?? [];
    const row: ModSessionMessage = {
      role: record.type === 'assistant' ? 'assistant' : 'user',
      text: record.type === 'user' ? userText(record, parts) : textOf(parts),
      toolUses: [],
      uuid: record.uuid,
    };
    for (const part of parts) {
      const call = part.functionCall;
      if (call && row.role === 'assistant') {
        const name = canonicalToolName(call.name ?? '');
        const args = call.args ?? {};
        const registry =
          name === ToolNames.TOOL_CALL ? getRegistry?.() : undefined;
        const target = registry && modDeferredTarget(args, registry);
        const resolved =
          target && registry.isDeferredAndHidden(target.name)
            ? target
            : { name, args };
        const use: ModToolUse = {
          tool_use_id: call.id ?? '',
          tool: resolved.name,
          input: resolved.args,
        };
        row.toolUses.push(use);
        if (call.id) uses.set(call.id, use);
      }
      const response = part.functionResponse;
      if (response) {
        const { text, isError } = answer(response.response);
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
    picked = rows.slice(at + 1, at + 1 + MOD_MAX_MESSAGE_ROWS);
  } else picked = rows.slice(-(range.last ?? MOD_MAX_MESSAGE_ROWS));
  const ranged = range.last !== undefined || range.after !== undefined;
  const fitted: ModSessionMessage[] = [];
  let bytes = 2;
  for (const row of range.after !== undefined ? picked : picked.reverse()) {
    if (!ranged) delete row.uuid;
    let kept = fitValue(row, MAX_STRING) as ModSessionMessage;
    if (!fitted.length && bytes + size(kept) > MAX_REPLY_BYTES)
      kept = shrink(row);
    bytes += size(kept);
    if (bytes > MAX_REPLY_BYTES) break;
    fitted.push(kept);
  }
  return range.after !== undefined ? fitted : fitted.reverse();
}
