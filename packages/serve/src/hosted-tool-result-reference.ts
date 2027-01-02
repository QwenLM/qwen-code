/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type { Part } from '@google/genai';
import type { ToolCallRequestInfo } from '@qwen-code/qwen-code-core/core/turn.js';
import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import {
  toolResponseRecoveryText,
  type ToolOutputReferenceResolver,
} from '@qwen-code/qwen-code-core/tools/tool-response-finalizer.js';
import {
  InvalidWorkspaceRelativePathError,
  normalizeWorkspaceRelativePath,
} from './managed-workspace-binding.js';

export const HOSTED_TOOL_RESULT_SCHEME = 'tool-result://';
export const HOSTED_TOOL_RESULT_UNAVAILABLE_ERROR =
  'This tool-result reference is not available in this Session. Rerun the original tool with narrower output if needed.';

const DIGEST_HEX_LENGTH = 32;
const MAX_CALL_ID_LENGTH = 256;
const VIRTUAL_LINE_MAX_CHARS = 2_000;
const MAX_READ_CHUNK_CHARS = 8_000;
const MIN_BUDGET_CHUNK_CHARS = 256;
const MIN_VIRTUAL_LINE_CHARS = 32;
const MAX_CACHED_CALL_IDS = 64;
const MAX_CACHED_CHARS = 512 * 1024;
const REFERENCE_PATTERN =
  /^tool-result:\/\/([A-Za-z0-9\-._~%]+)\/([0-9a-f]{32})$/;
const ALLOWED_READ_KEYS = new Set(['file_path', 'offset', 'limit', 'pages']);

export interface ParsedHostedToolResultReference {
  readonly callId: string;
  readonly digestPrefix: string;
  readonly canonical: string;
}

function hasControlCharacter(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function encodeCallId(callId: string): string | undefined {
  if (
    callId.length < 1 ||
    callId.length > MAX_CALL_ID_LENGTH ||
    callId === '.' ||
    callId === '..' ||
    hasControlCharacter(callId)
  ) {
    return undefined;
  }
  try {
    return encodeURIComponent(callId).replace(
      /[!'()*]/g,
      (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
  } catch {
    return undefined;
  }
}

export function toolResultContentDigest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function formatHostedToolResultReference(
  callId: string,
  content: string,
): string | undefined {
  const encoded = encodeCallId(callId);
  if (!encoded) {
    return undefined;
  }
  const digestPrefix = toolResultContentDigest(content).slice(
    0,
    DIGEST_HEX_LENGTH,
  );
  return `${HOSTED_TOOL_RESULT_SCHEME}${encoded}/${digestPrefix}`;
}

export function isHostedToolResultReferenceCandidate(value: string): boolean {
  return value.toLowerCase().startsWith(HOSTED_TOOL_RESULT_SCHEME);
}

export function parseHostedToolResultReference(
  value: string,
): ParsedHostedToolResultReference | undefined {
  const match = REFERENCE_PATTERN.exec(value);
  if (!match) {
    return undefined;
  }
  const [, rawEncoded, digestPrefix] = match;
  let callId: string;
  try {
    callId = decodeURIComponent(rawEncoded);
  } catch {
    return undefined;
  }
  if (encodeCallId(callId) !== rawEncoded) {
    return undefined;
  }
  return {
    callId,
    digestPrefix,
    canonical: value,
  };
}

export function validateHostedToolResultReadArgs(
  args: Readonly<Record<string, unknown>>,
  trimmedFilePath: string,
): { input: Record<string, unknown>; error?: string } {
  if (args['extension_source'] !== undefined) {
    return {
      input: { ...args },
      error:
        'Hosted read_file cannot combine a tool-result:// reference with extension_source.',
    };
  }
  const unknownKey = Object.keys(args).find(
    (key) => !ALLOWED_READ_KEYS.has(key),
  );
  if (unknownKey !== undefined) {
    return {
      input: { ...args },
      error: `Hosted read_file does not accept "${unknownKey}" for tool-result:// references.`,
    };
  }
  const parsed = parseHostedToolResultReference(trimmedFilePath);
  if (!parsed) {
    return {
      input: { ...args },
      error:
        'Invalid tool-result:// reference. Pass the exact tool-result:// reference advertised by the truncated tool result.',
    };
  }
  const pages = args['pages'];
  if (pages !== undefined && pages !== null) {
    return {
      input: { ...args },
      error:
        'Hosted read_file does not support pages for tool-result:// references.',
    };
  }
  const offset = args['offset'];
  if (
    offset !== undefined &&
    (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)
  ) {
    return {
      input: { ...args },
      error: 'Hosted read_file offset must be a non-negative integer.',
    };
  }
  const limit = args['limit'];
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)
  ) {
    return {
      input: { ...args },
      error: 'Hosted read_file limit must be a positive integer.',
    };
  }
  return {
    input: {
      file_path: parsed.canonical,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  };
}

function matchParts(
  parts: readonly Part[],
  callId: string,
  digestPrefix: string,
  exactDigest?: string,
): string | undefined {
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index];
    if (part.functionResponse?.id !== callId) {
      continue;
    }
    const text = toolResponseRecoveryText(part);
    if (!text) {
      continue;
    }
    const digest = toolResultContentDigest(text);
    if (
      exactDigest !== undefined
        ? digest === exactDigest
        : digest.startsWith(digestPrefix)
    ) {
      return text;
    }
  }
  return undefined;
}

export async function findHostedToolResultContent(params: {
  readonly callId: string;
  readonly digestPrefix: string;
  readonly exactDigest?: string;
  readonly inMemoryParts?: readonly Part[];
  readonly loadProjectedRecords: () => Promise<readonly ChatRecord[]>;
}): Promise<string | undefined> {
  if (params.inMemoryParts?.length) {
    const hit = matchParts(
      params.inMemoryParts,
      params.callId,
      params.digestPrefix,
      params.exactDigest,
    );
    if (hit !== undefined) {
      return hit;
    }
  }
  const records = await params.loadProjectedRecords();
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    if (record.type !== 'tool_result' || !record.message?.parts?.length) {
      continue;
    }
    const hit = matchParts(
      record.message.parts,
      params.callId,
      params.digestPrefix,
      params.exactDigest,
    );
    if (hit !== undefined) {
      return hit;
    }
  }
  return undefined;
}

function splitIntoVirtualLines(
  content: string,
  maxLineChars = VIRTUAL_LINE_MAX_CHARS,
): string[] {
  const effectiveMax = Math.max(2, Math.floor(maxLineChars));
  const result: string[] = [];
  for (const line of content.split('\n')) {
    if (line.length <= effectiveMax) {
      result.push(line);
      continue;
    }
    let start = 0;
    while (start < line.length) {
      let end = Math.min(start + effectiveMax, line.length);
      if (end < line.length) {
        const last = line.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff && end - 1 > start) {
          end--;
        }
      }
      result.push(line.slice(start, end));
      start = end;
    }
  }
  return result;
}

export function pageHostedToolResultContent(params: {
  readonly reference: string;
  readonly content: string;
  readonly offset?: number;
  readonly limit?: number;
  readonly toolOutputBudget?: number;
}): string {
  const hasBudget =
    params.toolOutputBudget !== undefined &&
    Number.isFinite(params.toolOutputBudget) &&
    params.toolOutputBudget > 0;
  let charCap = MAX_READ_CHUNK_CHARS;
  if (hasBudget) {
    const digits = String(Math.max(1, params.content.length)).length;
    // Worst-case header: `Lines N-N of N from <ref>; next offset: N\n\n`
    const headerOverhead = 36 + digits * 4 + params.reference.length;
    const maxBodyForBudget = Math.max(
      MIN_VIRTUAL_LINE_CHARS,
      Math.floor(params.toolOutputBudget!) - headerOverhead,
    );
    const preferred = Math.max(
      MIN_BUDGET_CHUNK_CHARS,
      Math.floor(params.toolOutputBudget! / 2),
    );
    charCap = Math.min(MAX_READ_CHUNK_CHARS, maxBodyForBudget, preferred);
  }
  const virtualLineMaxChars = Math.min(VIRTUAL_LINE_MAX_CHARS, charCap);
  const lines = splitIntoVirtualLines(params.content, virtualLineMaxChars);
  const start = params.offset ?? 0;
  if (start >= lines.length) {
    return `Offset ${start} is past the end of ${params.reference} (${lines.length} lines total).`;
  }
  const maxEnd =
    params.limit !== undefined
      ? Math.min(lines.length, start + params.limit)
      : lines.length;
  const selected: string[] = [];
  let usedChars = 0;
  for (let index = start; index < maxEnd; index++) {
    const line = lines[index];
    const added = selected.length === 0 ? line.length : line.length + 1;
    if (selected.length > 0 && usedChars + added > charCap) {
      break;
    }
    selected.push(line);
    usedChars += added;
  }
  const endExclusive = start + selected.length;
  const header =
    endExclusive < lines.length
      ? `Lines ${start}-${endExclusive - 1} of ${lines.length} from ${params.reference}; next offset: ${endExclusive}`
      : `Lines ${start}-${endExclusive - 1} of ${lines.length} from ${params.reference} (end)`;
  return `${header}\n\n${selected.join('\n')}`;
}

export function recordCommittedToolResults(
  store: Map<string, Part[]>,
  parts: readonly Part[],
): void {
  for (const part of parts) {
    const callId = part.functionResponse?.id;
    if (!callId) continue;
    const existing = store.get(callId);
    if (existing) existing.push(part);
    else store.set(callId, [part]);
  }
}

export function isDispatchedToolResultRead(
  call: Pick<ToolCallRequestInfo, 'name' | 'args'>,
  response: Record<string, unknown> | undefined,
): boolean {
  return (
    call.name === 'read_file' &&
    typeof call.args['file_path'] === 'string' &&
    parseHostedToolResultReference(call.args['file_path'].trim()) !==
      undefined &&
    response?.['executionStatus'] !== undefined
  );
}

export function isRestoredToolResultRead(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
): boolean {
  return (
    toolName === 'read_file' &&
    typeof input['file_path'] === 'string' &&
    input['extension_source'] === undefined &&
    parseHostedToolResultReference(input['file_path']) !== undefined
  );
}

export function validateHostedFileToolResultRef(
  call: Pick<ToolCallRequestInfo, 'name' | 'args'>,
  trimmedFilePath: string,
):
  | { input: Record<string, unknown>; error?: string; toolResult: boolean }
  | undefined {
  if (!isHostedToolResultReferenceCandidate(trimmedFilePath)) {
    return undefined;
  }
  if (call.name !== 'read_file') {
    return {
      input: { ...call.args },
      error:
        'tool-result:// references are read-only and supported only by read_file.',
      toolResult: false,
    };
  }
  const checked = validateHostedToolResultReadArgs(call.args, trimmedFilePath);
  return {
    input: checked.input,
    error: checked.error,
    toolResult: checked.error === undefined,
  };
}

export function validateHostedFileToolInput(
  call: Pick<ToolCallRequestInfo, 'name' | 'args'>,
): {
  input: Record<string, unknown>;
  validationError?: string;
  toolResult: boolean;
} {
  const file = call.args['file_path'];
  const filePathError =
    'Hosted file tools require file_path relative to the saved Session working directory. Absolute paths and ".." traversal are not allowed. Correct file_path and retry.';
  if (typeof file !== 'string') {
    return {
      input: { ...call.args },
      validationError: filePathError,
      toolResult: false,
    };
  }
  const trimmed = file.trim();
  const checked = validateHostedFileToolResultRef(call, trimmed);
  if (checked) {
    return {
      input: checked.input,
      validationError: checked.error,
      toolResult: checked.toolResult,
    };
  }
  const input: Record<string, unknown> = { ...call.args };
  try {
    input['file_path'] =
      trimmed.startsWith('extension://') &&
      call.args['extension_source'] !== undefined
        ? trimmed
        : normalizeWorkspaceRelativePath(trimmed);
  } catch (cause) {
    if (!(cause instanceof InvalidWorkspaceRelativePathError)) {
      throw cause;
    }
    return { input, validationError: filePathError, toolResult: false };
  }
  return { input, toolResult: false };
}

export function brokerRequestAfterHooks<T>(
  requests: readonly T[],
  decided: ReadonlyArray<string | undefined>,
  skipsBroker: (request: T) => boolean,
): T | undefined {
  return requests.find(
    (request, index) => decided[index] === undefined && !skipsBroker(request),
  );
}

function partsCharLength(parts: readonly Part[]): number {
  let total = 0;
  for (const part of parts) {
    total += toolResponseRecoveryText(part)?.length ?? 0;
  }
  return total;
}

export class HostedToolResultSession {
  private readonly committed = new Map<string, Part[]>();
  private readonly entryChars = new Map<string, number>();
  private cachedChars = 0;
  private projectedCache?: Promise<readonly ChatRecord[]>;

  constructor(
    private readonly deps: {
      readonly loadProjectedRecords: () => Promise<readonly ChatRecord[]>;
      readonly toResponse: (name: string, id: string, parts: Part[]) => Part[];
      readonly toError: (
        name: string,
        id: string,
        parts: Part[],
        message: string,
      ) => Part[];
      readonly fitsInline: (
        type: 'assistant' | 'tool_result',
        parts: Part[],
        model: string,
      ) => boolean;
      readonly commit: (parts: Part[], model: string) => Promise<unknown>;
    },
    private readonly limits: {
      readonly maxCallIds?: number;
      readonly maxChars?: number;
    } = {},
  ) {}

  invalidateProjection(): void {
    this.projectedCache = undefined;
  }

  private loadProjectedRecords = (): Promise<readonly ChatRecord[]> => {
    if (!this.projectedCache) {
      const pending = this.deps.loadProjectedRecords().catch((error) => {
        if (this.projectedCache === pending) {
          this.projectedCache = undefined;
        }
        throw error;
      });
      this.projectedCache = pending;
    }
    return this.projectedCache;
  };

  record(parts: readonly Part[]): void {
    this.projectedCache = undefined;
    const maxCallIds = this.limits.maxCallIds ?? MAX_CACHED_CALL_IDS;
    const maxChars = this.limits.maxChars ?? MAX_CACHED_CHARS;
    for (const part of parts) {
      const callId = part.functionResponse?.id;
      if (!callId) continue;
      const existing = this.committed.get(callId);
      const addedChars = partsCharLength([part]);
      if (existing) {
        existing.push(part);
        // Refresh LRU recency.
        this.committed.delete(callId);
        this.committed.set(callId, existing);
        this.entryChars.set(
          callId,
          (this.entryChars.get(callId) ?? 0) + addedChars,
        );
      } else {
        this.committed.set(callId, [part]);
        this.entryChars.set(callId, addedChars);
      }
      this.cachedChars += addedChars;
    }
    while (
      this.committed.size > maxCallIds ||
      (this.cachedChars > maxChars && this.committed.size > 0)
    ) {
      const oldest = this.committed.keys().next().value;
      if (oldest === undefined) break;
      this.committed.delete(oldest);
      this.cachedChars -= this.entryChars.get(oldest) ?? 0;
      this.entryChars.delete(oldest);
    }
  }

  resolve(
    input: Parameters<ToolOutputReferenceResolver>[0],
    canReadFile: boolean,
  ): Promise<string | undefined> {
    return resolveHostedToolResultReference({
      input,
      canReadFile,
      committedToolResults: this.committed,
      loadProjectedRecords: this.loadProjectedRecords,
    });
  }

  executeRead(
    request: {
      readonly call: Pick<ToolCallRequestInfo, 'name' | 'callId'>;
      readonly input: Readonly<Record<string, unknown>>;
    },
    toolOutputBudget: number,
    model: string,
    signal: AbortSignal,
  ): Promise<Part[]> {
    return executeHostedToolResultRead({
      request,
      committedToolResults: this.committed,
      loadProjectedRecords: this.loadProjectedRecords,
      toolOutputBudget,
      signal,
      toResponse: this.deps.toResponse,
      toError: this.deps.toError,
      fitsInline: (parts) => this.deps.fitsInline('tool_result', parts, model),
      commit: async (parts) => {
        const result = await this.deps.commit(parts, model);
        this.projectedCache = undefined;
        return result;
      },
    });
  }
}

export async function resolveHostedToolResultReference(params: {
  readonly input: {
    readonly functionCallId: string | undefined;
    readonly toolName: string;
    readonly content: string;
  };
  readonly canReadFile: boolean;
  readonly committedToolResults: ReadonlyMap<string, Part[]>;
  readonly loadProjectedRecords: () => Promise<readonly ChatRecord[]>;
}): Promise<string | undefined> {
  if (
    !params.canReadFile ||
    !params.input.functionCallId ||
    !params.input.content
  ) {
    return undefined;
  }
  const exactDigest = toolResultContentDigest(params.input.content);
  const reference = formatHostedToolResultReference(
    params.input.functionCallId,
    params.input.content,
  );
  if (!reference) {
    return undefined;
  }
  const found = await findHostedToolResultContent({
    callId: params.input.functionCallId,
    digestPrefix: exactDigest.slice(0, DIGEST_HEX_LENGTH),
    exactDigest,
    inMemoryParts: params.committedToolResults.get(params.input.functionCallId),
    loadProjectedRecords: params.loadProjectedRecords,
  });
  return found !== undefined ? reference : undefined;
}

export async function executeHostedToolResultRead(params: {
  readonly request: {
    readonly call: Pick<ToolCallRequestInfo, 'name' | 'callId'>;
    readonly input: Readonly<Record<string, unknown>>;
  };
  readonly committedToolResults: ReadonlyMap<string, Part[]>;
  readonly loadProjectedRecords: () => Promise<readonly ChatRecord[]>;
  readonly toolOutputBudget: number;
  readonly signal: AbortSignal;
  readonly toResponse: (name: string, id: string, parts: Part[]) => Part[];
  readonly toError: (
    name: string,
    id: string,
    parts: Part[],
    message: string,
  ) => Part[];
  readonly fitsInline: (parts: Part[]) => boolean;
  readonly commit: (parts: Part[]) => Promise<unknown>;
}): Promise<Part[]> {
  const { request, signal } = params;
  const filePath = request.input['file_path'];
  const parsed =
    typeof filePath === 'string'
      ? parseHostedToolResultReference(filePath)
      : undefined;
  signal.throwIfAborted();
  const content = parsed
    ? await findHostedToolResultContent({
        callId: parsed.callId,
        digestPrefix: parsed.digestPrefix,
        inMemoryParts: params.committedToolResults.get(parsed.callId),
        loadProjectedRecords: params.loadProjectedRecords,
      })
    : undefined;
  signal.throwIfAborted();
  let parts: Part[];
  let executionStatus: 'success' | 'error';
  if (!parsed || content === undefined) {
    parts = params.toError(
      request.call.name,
      request.call.callId,
      [],
      HOSTED_TOOL_RESULT_UNAVAILABLE_ERROR,
    );
    executionStatus = 'error';
  } else {
    const text = pageHostedToolResultContent({
      reference: parsed.canonical,
      content,
      offset: request.input['offset'] as number | undefined,
      limit: request.input['limit'] as number | undefined,
      toolOutputBudget: params.toolOutputBudget,
    });
    parts = params.toResponse(request.call.name, request.call.callId, [
      { text },
    ]);
    executionStatus = 'success';
  }
  for (const part of parts) {
    if (part.functionResponse) {
      part.functionResponse.response = {
        ...part.functionResponse.response,
        executionStatus,
      };
    }
  }
  if (!params.fitsInline(parts)) {
    throw new Error(
      'Hosted tool result read exceeds the inline Session Store limit.',
    );
  }
  await params.commit(parts);
  return parts;
}
