/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  isShellResultDisplay,
  mapShellResultText,
} from '@qwen-code/qwen-code-core/shellResult';
import { Buffer } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { isA2uiToolMeta } from '@qwen-code/acp-bridge/bridgeClient';
import {
  JSON_STRING_DELIMITER_BYTES,
  jsonStringJsonByteLength,
  jsonStringPayloadByteLength,
  projectJsonStringToByteBudget,
  truncateJsonStringPayload,
} from '../../utils/json-string-byte-projection.js';

export const ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET = 65_536;
export const ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER =
  '\n[... truncated for ACP transport ...]\n';

interface CanonicalTextContentBlock {
  type: 'content';
  content: {
    type: 'text';
    text: string;
  };
}

const EMPTY_CONTENT_ARRAY_JSON_BYTES = Buffer.byteLength('[]', 'utf8');
const EMPTY_TEXT_BLOCK_JSON_BYTES = Buffer.byteLength(
  JSON.stringify(createTextBlock('')),
  'utf8',
);
const JSON_ARRAY_SEPARATOR_BYTES = 1;
const TRUNCATION_MARKER_PAYLOAD_BYTES =
  jsonStringJsonByteLength(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER) -
  JSON_STRING_DELIMITER_BYTES;
const MAX_CANONICAL_TEXT_BLOCKS = Math.floor(
  (ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET -
    EMPTY_CONTENT_ARRAY_JSON_BYTES +
    JSON_ARRAY_SEPARATOR_BYTES) /
    (EMPTY_TEXT_BLOCK_JSON_BYTES + JSON_ARRAY_SEPARATOR_BYTES),
);

function createTextBlock(text: string): CanonicalTextContentBlock {
  return {
    type: 'content',
    content: { type: 'text', text },
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  first: string,
  second: string,
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    Object.hasOwn(value, first) &&
    Object.hasOwn(value, second)
  );
}

function canonicalTextBlocks(
  value: unknown,
): CanonicalTextContentBlock[] | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const block of value) {
    if (
      !isObjectRecord(block) ||
      !hasExactKeys(block, 'type', 'content') ||
      block['type'] !== 'content' ||
      !isObjectRecord(block['content']) ||
      !hasExactKeys(block['content'], 'type', 'text') ||
      block['content']['type'] !== 'text' ||
      typeof block['content']['text'] !== 'string'
    ) {
      return undefined;
    }
  }
  return value as CanonicalTextContentBlock[];
}

function contentSkeletonBytes(blockCount: number): number {
  if (blockCount === 0) return EMPTY_CONTENT_ARRAY_JSON_BYTES;
  return (
    EMPTY_CONTENT_ARRAY_JSON_BYTES +
    blockCount * EMPTY_TEXT_BLOCK_JSON_BYTES +
    (blockCount - 1) * JSON_ARRAY_SEPARATOR_BYTES
  );
}

function fallbackContent(): CanonicalTextContentBlock[] {
  return [createTextBlock(ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER)];
}

function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function allocatePayloadBudgets(
  payloadBytes: readonly number[],
  availableBytes: number,
): number[] | undefined {
  const base = payloadBytes.map((bytes) =>
    Math.min(bytes, TRUNCATION_MARKER_PAYLOAD_BYTES),
  );
  let remaining = availableBytes - base.reduce((sum, bytes) => sum + bytes, 0);
  if (remaining < 0) return undefined;

  const capacities = payloadBytes.map((bytes, index) => ({
    index,
    capacity: bytes - base[index],
  }));
  const sorted = capacities
    .filter(({ capacity }) => capacity > 0)
    .sort((left, right) =>
      left.capacity === right.capacity
        ? left.index - right.index
        : left.capacity - right.capacity,
    );
  let active = sorted.length;
  let position = 0;
  let level = 0;
  let remainder = 0;
  while (position < sorted.length && active > 0 && remaining > 0) {
    const nextLevel = sorted[position].capacity;
    const cost = (nextLevel - level) * active;
    if (cost > remaining) {
      level += Math.floor(remaining / active);
      remainder = remaining % active;
      remaining = 0;
      break;
    }
    level = nextLevel;
    remaining -= cost;
    while (
      position < sorted.length &&
      sorted[position].capacity === nextLevel
    ) {
      position++;
      active--;
    }
  }

  const allocations = base.map(
    (bytes, index) => bytes + Math.min(capacities[index].capacity, level),
  );
  if (remainder > 0) {
    for (const { index, capacity } of capacities) {
      if (remainder === 0) break;
      if (capacity > level) {
        allocations[index]++;
        remainder--;
      }
    }
  }
  return allocations;
}

function projectContent(
  original: CanonicalTextContentBlock[],
): CanonicalTextContentBlock[] {
  if (original.length > MAX_CANONICAL_TEXT_BLOCKS) return fallbackContent();
  const skeletonBytes = contentSkeletonBytes(original.length);
  const availablePayloadBytes =
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - skeletonBytes;
  let remainingPayloadBytes = availablePayloadBytes;
  let needsProjection = false;
  for (const block of original) {
    const payloadBytes = jsonStringPayloadByteLength(
      block.content.text,
      remainingPayloadBytes,
    );
    if (payloadBytes > remainingPayloadBytes) {
      needsProjection = true;
      break;
    }
    remainingPayloadBytes -= payloadBytes;
  }
  if (!needsProjection) return original;

  const baseScans = original.map((block) =>
    jsonStringPayloadByteLength(
      block.content.text,
      TRUNCATION_MARKER_PAYLOAD_BYTES,
    ),
  );
  const basePayloadBytes = baseScans.map((bytes) =>
    Math.min(bytes, TRUNCATION_MARKER_PAYLOAD_BYTES),
  );
  const baseTotal = basePayloadBytes.reduce((sum, bytes) => sum + bytes, 0);
  if (baseTotal > availablePayloadBytes) return fallbackContent();

  const payloadBytes = original.map((block, index) => {
    if (baseScans[index] <= TRUNCATION_MARKER_PAYLOAD_BYTES) {
      return baseScans[index];
    }
    const maximumAllocation =
      availablePayloadBytes - baseTotal + basePayloadBytes[index];
    const bytes = jsonStringPayloadByteLength(
      block.content.text,
      maximumAllocation,
    );
    // Other blocks always retain their base, so this block cannot receive
    // more than maximumAllocation. One extra byte is enough to mean truncated.
    return bytes <= maximumAllocation ? bytes : maximumAllocation + 1;
  });

  const allocations = allocatePayloadBudgets(
    payloadBytes,
    availablePayloadBytes,
  );
  if (!allocations) return fallbackContent();

  const projected = original.map((block, index) => {
    if (payloadBytes[index] <= allocations[index]) return block;
    return createTextBlock(
      truncateJsonStringPayload(
        block.content.text,
        payloadBytes[index],
        allocations[index],
        ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
      ),
    );
  });
  return jsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ? projected
    : fallbackContent();
}

function projectRawOutput(value: string): string {
  const payloadBudget =
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - JSON_STRING_DELIMITER_BYTES;
  const payloadBytes = jsonStringPayloadByteLength(value, payloadBudget);
  if (payloadBytes <= payloadBudget) return value;
  const projected = truncateJsonStringPayload(
    value,
    payloadBytes,
    payloadBudget,
    ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  );
  return jsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ? projected
    : ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER;
}

const TASK_EXECUTION_FIELD_JSON_BYTE_BUDGETS: Readonly<Record<string, number>> =
  {
    type: 64,
    status: 64,
    executionMode: 64,
    subagentColor: 128,
    subagentName: 256,
    terminateReason: 512,
    error: 512,
    taskDescription: 1024,
    taskPrompt: 2048,
    result: 8192,
  };
const TASK_EXECUTION_DEFAULT_STRING_JSON_BYTE_BUDGET = 512;
const TASK_EXECUTION_PENDING_CONFIRMATION_JSON_BYTE_BUDGET = 8192;
const TASK_EXECUTION_NESTED_FIELD_JSON_BYTE_BUDGET = 2048;
const TASK_EXECUTION_TOOL_CALL_JSON_BYTE_BUDGETS: Readonly<
  Record<string, number>
> = {
  callId: 256,
  name: 256,
  status: 64,
  description: 512,
  resultDisplay: 1024,
  error: 512,
};
const TASK_EXECUTION_TOOL_CALL_DEFAULT_STRING_JSON_BYTE_BUDGET = 256;
const TASK_EXECUTION_TOOL_CALL_ARGS_JSON_BYTE_BUDGET = 512;
const TASK_EXECUTION_TOOL_CALL_SMALL_JSON_BYTE_BUDGET = 256;
const STRUCTURED_RAW_OUTPUT_SMALL_FIELD_JSON_BYTE_BUDGET = 256;
const MAX_STRUCTURED_PROJECTION_DEPTH = 12;
const TASK_EXECUTION_BASE_BUDGET_RESERVE = 512;

function safeJsonByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized === undefined
      ? Number.POSITIVE_INFINITY
      : Buffer.byteLength(serialized, 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function defineProjectedProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function projectStringToJsonByteBudget(
  value: string,
  budgetBytes: number,
): string {
  return projectJsonStringToByteBudget(
    value,
    budgetBytes,
    ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
  );
}

function fitJsonValueToBudget(
  value: unknown,
  budgetBytes: number,
  depth: number,
): unknown {
  if (budgetBytes <= 0) return undefined;
  if (typeof value === 'string') {
    return projectStringToJsonByteBudget(value, budgetBytes);
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return safeJsonByteLength(value) <= budgetBytes ? value : undefined;
  }
  if (typeof value !== 'object') return undefined;
  if (depth >= MAX_STRUCTURED_PROJECTION_DEPTH) return undefined;
  if (safeJsonByteLength(value) <= budgetBytes) return value;

  if (Array.isArray(value)) {
    const retained: unknown[] = [];
    let usedBytes = 2;
    for (let index = value.length - 1; index >= 0; index--) {
      const separatorBytes = retained.length === 0 ? 0 : 1;
      const itemBudget = budgetBytes - usedBytes - separatorBytes;
      if (itemBudget <= 0) break;
      const projected = fitJsonValueToBudget(
        value[index],
        itemBudget,
        depth + 1,
      );
      if (projected === undefined) break;
      const projectedBytes = safeJsonByteLength(projected);
      if (usedBytes + separatorBytes + projectedBytes > budgetBytes) break;
      retained.push(projected);
      usedBytes += separatorBytes + projectedBytes;
    }
    retained.reverse();
    return retained;
  }

  if (!isObjectRecord(value)) return undefined;
  const entries = Object.entries(value);
  const result: Record<string, unknown> = {};
  const included = new Set<string>();
  let usedBytes = 2;
  for (const [key, entryValue] of entries) {
    const entryBytes = safeJsonByteLength(entryValue);
    if (entryBytes > STRUCTURED_RAW_OUTPUT_SMALL_FIELD_JSON_BYTE_BUDGET) {
      continue;
    }
    const separatorBytes = included.size === 0 ? 0 : 1;
    const keyBytes = jsonStringJsonByteLength(key) + 1;
    if (usedBytes + separatorBytes + keyBytes + entryBytes > budgetBytes) {
      continue;
    }
    defineProjectedProperty(result, key, entryValue);
    included.add(key);
    usedBytes += separatorBytes + keyBytes + entryBytes;
  }
  for (const [key, entryValue] of entries) {
    if (included.has(key)) continue;
    const separatorBytes = included.size === 0 ? 0 : 1;
    const keyBytes = jsonStringJsonByteLength(key) + 1;
    const valueBudget = budgetBytes - usedBytes - separatorBytes - keyBytes;
    if (valueBudget <= 0) break;
    const projected = fitJsonValueToBudget(entryValue, valueBudget, depth + 1);
    if (projected === undefined) continue;
    const projectedBytes = safeJsonByteLength(projected);
    if (usedBytes + separatorBytes + keyBytes + projectedBytes > budgetBytes) {
      continue;
    }
    defineProjectedProperty(result, key, projected);
    included.add(key);
    usedBytes += separatorBytes + keyBytes + projectedBytes;
  }
  return result;
}

function isTaskExecutionDisplay(
  value: unknown,
): value is Record<string, unknown> {
  return isObjectRecord(value) && value['type'] === 'task_execution';
}

function isMcpAppDisplay(value: unknown): boolean {
  return isObjectRecord(value) && value['type'] === 'mcp_app';
}

function projectTaskExecutionToolCall(entry: unknown): unknown {
  if (!isObjectRecord(entry)) {
    if (typeof entry === 'string') {
      return projectStringToJsonByteBudget(
        entry,
        TASK_EXECUTION_TOOL_CALL_DEFAULT_STRING_JSON_BYTE_BUDGET,
      );
    }
    return safeJsonByteLength(entry) <=
      TASK_EXECUTION_TOOL_CALL_SMALL_JSON_BYTE_BUDGET
      ? entry
      : {};
  }
  const compact: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'responseParts' || key === 'boundaryArtifact') continue;
    if (key === 'args') {
      if (
        safeJsonByteLength(value) <=
        TASK_EXECUTION_TOOL_CALL_ARGS_JSON_BYTE_BUDGET
      ) {
        defineProjectedProperty(compact, key, value);
      }
      continue;
    }
    if (typeof value === 'string') {
      const budget =
        TASK_EXECUTION_TOOL_CALL_JSON_BYTE_BUDGETS[key] ??
        TASK_EXECUTION_TOOL_CALL_DEFAULT_STRING_JSON_BYTE_BUDGET;
      defineProjectedProperty(
        compact,
        key,
        projectStringToJsonByteBudget(value, budget),
      );
      continue;
    }
    if (
      safeJsonByteLength(value) <=
      TASK_EXECUTION_TOOL_CALL_SMALL_JSON_BYTE_BUDGET
    ) {
      defineProjectedProperty(compact, key, value);
    }
  }
  return compact;
}

function minimalTaskExecutionFallback(
  base: Record<string, unknown>,
  callCount: number,
): Record<string, unknown> {
  const fallback: Record<string, unknown> = { type: 'task_execution' };
  if (typeof base['status'] === 'string') {
    defineProjectedProperty(
      fallback,
      'status',
      projectStringToJsonByteBudget(base['status'], 64),
    );
  }
  if (typeof base['subagentName'] === 'string') {
    defineProjectedProperty(
      fallback,
      'subagentName',
      projectStringToJsonByteBudget(base['subagentName'], 256),
    );
  }
  if (
    base['executor'] === 'acp' ||
    base['executor'] === 'codex' ||
    base['executor'] === 'in-process'
  ) {
    defineProjectedProperty(fallback, 'executor', base['executor']);
  }
  defineProjectedProperty(fallback, 'toolCalls', []);
  if (callCount > 0) {
    defineProjectedProperty(fallback, 'toolCallsOmittedCount', callCount);
  }
  return fallback;
}

function packTaskExecutionToolCalls(
  baseInput: Record<string, unknown>,
  calls: readonly unknown[],
): Record<string, unknown> {
  let base = baseInput;
  const maxBaseBytes =
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - TASK_EXECUTION_BASE_BUDGET_RESERVE;
  if (safeJsonByteLength({ ...base, toolCalls: [] }) > maxBaseBytes) {
    const projectedBase = fitJsonValueToBudget(base, maxBaseBytes - 16, 0);
    base = isObjectRecord(projectedBase)
      ? projectedBase
      : { type: 'task_execution' };
  }
  let baseWithEmptyCalls = { ...base, toolCalls: [] };
  let baseBytes = safeJsonByteLength(baseWithEmptyCalls);
  if (baseBytes > ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET) {
    const projectedBase = fitJsonValueToBudget(
      base,
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET - 64,
      0,
    );
    base = isObjectRecord(projectedBase)
      ? projectedBase
      : { type: 'task_execution' };
    baseWithEmptyCalls = { ...base, toolCalls: [] };
    baseBytes = safeJsonByteLength(baseWithEmptyCalls);
    if (baseBytes > ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET) {
      return minimalTaskExecutionFallback(base, calls.length);
    }
  }

  const totalCalls = calls.length;
  const compactedCalls = calls.map(projectTaskExecutionToolCall);
  const entryBytes = compactedCalls.map((entry) => safeJsonByteLength(entry));
  const suffixBytes = new Array<number>(totalCalls + 1).fill(0);
  for (let index = totalCalls - 1; index >= 0; index--) {
    suffixBytes[index] = suffixBytes[index + 1] + entryBytes[index];
  }

  const priorOmitted =
    typeof base['toolCallsOmittedCount'] === 'number' &&
    Number.isInteger(base['toolCallsOmittedCount']) &&
    base['toolCallsOmittedCount'] > 0
      ? base['toolCallsOmittedCount']
      : 0;
  let retainedCount = totalCalls;
  for (; retainedCount >= 0; retainedCount--) {
    const omitted = totalCalls - retainedCount;
    const totalOmitted = priorOmitted + omitted;
    const omittedFieldBytes =
      omitted > 0 && priorOmitted === 0
        ? jsonByteLength({ toolCallsOmittedCount: totalOmitted }) - 1
        : omitted > 0
          ? jsonByteLength(totalOmitted) - jsonByteLength(priorOmitted)
          : 0;
    const totalBytes =
      baseBytes +
      suffixBytes[totalCalls - retainedCount] +
      Math.max(0, retainedCount - 1) +
      omittedFieldBytes;
    if (totalBytes <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET) break;
  }
  if (retainedCount < 0) {
    return minimalTaskExecutionFallback(base, priorOmitted + totalCalls);
  }

  const omitted = totalCalls - retainedCount;
  const totalOmitted = priorOmitted + omitted;
  const projected = {
    ...baseWithEmptyCalls,
    toolCalls: compactedCalls.slice(totalCalls - retainedCount),
    ...(totalOmitted > 0 ? { toolCallsOmittedCount: totalOmitted } : {}),
  };
  return safeJsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ? projected
    : minimalTaskExecutionFallback(base, priorOmitted + totalCalls);
}

function projectTaskExecutionRawOutput(
  display: Record<string, unknown>,
): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  const rawToolCalls = display['toolCalls'];
  for (const [key, value] of Object.entries(display)) {
    if (key === 'toolCalls' && Array.isArray(value)) continue;
    if (typeof value === 'string') {
      const budget =
        TASK_EXECUTION_FIELD_JSON_BYTE_BUDGETS[key] ??
        TASK_EXECUTION_DEFAULT_STRING_JSON_BYTE_BUDGET;
      defineProjectedProperty(
        base,
        key,
        projectStringToJsonByteBudget(value, budget),
      );
      continue;
    }
    const budget =
      key === 'pendingConfirmation'
        ? TASK_EXECUTION_PENDING_CONFIRMATION_JSON_BYTE_BUDGET
        : TASK_EXECUTION_NESTED_FIELD_JSON_BYTE_BUDGET;
    const projected = fitJsonValueToBudget(value, budget, 0);
    if (projected !== undefined) {
      defineProjectedProperty(base, key, projected);
    }
  }
  if (Array.isArray(rawToolCalls)) {
    return packTaskExecutionToolCalls(base, rawToolCalls);
  }
  const projected = fitJsonValueToBudget(
    base,
    ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET,
    0,
  );
  return isObjectRecord(projected) ? projected : {};
}

function projectStructuredRawOutput(value: unknown): unknown {
  if (safeJsonByteLength(value) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET) {
    return value;
  }
  const projected = isTaskExecutionDisplay(value)
    ? projectTaskExecutionRawOutput(value)
    : fitJsonValueToBudget(value, ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET, 0);
  if (
    projected !== undefined &&
    safeJsonByteLength(projected) <= ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
  ) {
    return projected;
  }
  return { truncated: true };
}

function a2uiMeta(
  meta: Record<string, unknown> | undefined,
): { toolName?: string; serverId?: string } | undefined {
  if (!meta) return undefined;
  const toolName =
    typeof meta['toolName'] === 'string' ? meta['toolName'] : undefined;
  const serverId =
    typeof meta['serverId'] === 'string' ? meta['serverId'] : undefined;
  return toolName === undefined && serverId === undefined
    ? undefined
    : {
        ...(toolName === undefined ? {} : { toolName }),
        ...(serverId === undefined ? {} : { serverId }),
      };
}

export function projectAcpToolResultUpdate(
  update: SessionUpdate,
): SessionUpdate {
  const record = update as unknown as Record<string, unknown>;
  if (record['sessionUpdate'] !== 'tool_call_update') return update;
  const meta = isObjectRecord(record['_meta']) ? record['_meta'] : undefined;
  if (isA2uiToolMeta(a2uiMeta(meta))) return update;

  const content = canonicalTextBlocks(record['content']);
  const rawOutput = record['rawOutput'];
  if (
    content?.length === 1 &&
    typeof rawOutput === 'string' &&
    rawOutput === content[0].content.text
  ) {
    const projectedContent = projectContent(content);
    if (projectedContent === content) return update;
    const projectedText = projectedContent[0].content.text;
    return {
      ...record,
      content: projectedContent,
      rawOutput: projectedText,
    } as unknown as SessionUpdate;
  }

  const projectedContent = content ? projectContent(content) : undefined;
  let projectedRawOutput: unknown =
    typeof rawOutput === 'string'
      ? projectRawOutput(rawOutput)
      : typeof rawOutput === 'object' &&
          rawOutput !== null &&
          !isShellResultDisplay(rawOutput) &&
          !isMcpAppDisplay(rawOutput)
        ? projectStructuredRawOutput(rawOutput)
        : undefined;
  if (isShellResultDisplay(rawOutput)) {
    const structured = mapShellResultText(rawOutput, (text) => text);
    projectedRawOutput = isDeepStrictEqual(structured, rawOutput)
      ? rawOutput
      : structured;
    if (
      Buffer.byteLength(JSON.stringify(structured), 'utf8') >
      ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET
    ) {
      const payloadBytes: number[] = [];
      const skeleton = mapShellResultText(structured, (text) => {
        payloadBytes.push(jsonStringPayloadByteLength(text));
        return '';
      });
      const budgets = allocatePayloadBudgets(
        payloadBytes,
        ACP_TOOL_RESULT_TEXT_JSON_BYTE_BUDGET -
          Buffer.byteLength(JSON.stringify(skeleton), 'utf8'),
      )!;
      let index = 0;
      projectedRawOutput = mapShellResultText(structured, (text) =>
        truncateJsonStringPayload(
          text,
          jsonStringPayloadByteLength(text),
          budgets[index++],
          ACP_TOOL_RESULT_TEXT_TRUNCATION_MARKER,
        ),
      );
    }
  }
  const contentChanged =
    projectedContent !== undefined && projectedContent !== content;
  const rawOutputChanged =
    projectedRawOutput !== undefined && projectedRawOutput !== rawOutput;
  if (!contentChanged && !rawOutputChanged) return update;
  return {
    ...record,
    ...(contentChanged ? { content: projectedContent } : {}),
    ...(rawOutputChanged ? { rawOutput: projectedRawOutput } : {}),
  } as unknown as SessionUpdate;
}
