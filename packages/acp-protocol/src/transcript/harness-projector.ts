/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { parseJsonLineObjects } from './sniff-format.js';
import type {
  ProjectHarnessTranscriptOptions,
  ProjectedChatRecord,
  ProjectedHarnessMetadata,
  ProjectedHarnessTranscript,
  ProjectedPart,
  ProjectedTitleSource,
  ProjectedUsageMetadata,
} from './types.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeTimestamp(candidate: unknown, fallbackIso: string): string {
  if (typeof candidate === 'string' && Number.isFinite(Date.parse(candidate))) {
    return candidate;
  }
  return fallbackIso;
}

function serializeToolResultContent(
  content: unknown,
  toolUseResult: unknown,
): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        texts.push(block);
      } else if (isPlainObject(block)) {
        if (block['type'] === 'text' && typeof block['text'] === 'string') {
          texts.push(block['text']);
        } else if (typeof block['content'] === 'string') {
          texts.push(block['content']);
        } else {
          try {
            texts.push(JSON.stringify(block));
          } catch {
            // Ignore unserializable blocks.
          }
        }
      }
    }
    if (texts.length > 0) {
      return texts.join('\n');
    }
  }
  if (typeof toolUseResult === 'string') {
    return toolUseResult;
  }
  if (isPlainObject(toolUseResult)) {
    if (typeof toolUseResult['resultDisplay'] === 'string') {
      return toolUseResult['resultDisplay'];
    }
    if (typeof toolUseResult['output'] === 'string') {
      return toolUseResult['output'];
    }
    if (typeof toolUseResult['stdout'] === 'string') {
      return toolUseResult['stdout'];
    }
  }
  if (content !== undefined && content !== null) {
    try {
      return JSON.stringify(content);
    } catch {
      return String(content);
    }
  }
  return '';
}

function mapHarnessUsage(
  rawUsage: unknown,
): ProjectedUsageMetadata | undefined {
  if (!isPlainObject(rawUsage)) return undefined;
  const input =
    typeof rawUsage['input_tokens'] === 'number' &&
    Number.isFinite(rawUsage['input_tokens'])
      ? rawUsage['input_tokens']
      : undefined;
  const output =
    typeof rawUsage['output_tokens'] === 'number' &&
    Number.isFinite(rawUsage['output_tokens'])
      ? rawUsage['output_tokens']
      : undefined;
  const cacheRead =
    typeof rawUsage['cache_read_input_tokens'] === 'number' &&
    Number.isFinite(rawUsage['cache_read_input_tokens'])
      ? rawUsage['cache_read_input_tokens']
      : undefined;
  if (input === undefined && output === undefined && cacheRead === undefined) {
    return undefined;
  }
  const promptTokenCount = input ?? 0;
  const candidatesTokenCount = output ?? 0;
  const cachedContentTokenCount = cacheRead ?? 0;
  if (
    promptTokenCount === 0 &&
    candidatesTokenCount === 0 &&
    cachedContentTokenCount === 0
  ) {
    return undefined;
  }
  return {
    promptTokenCount,
    candidatesTokenCount,
    ...(cachedContentTokenCount > 0 ? { cachedContentTokenCount } : {}),
    totalTokenCount: promptTokenCount + candidatesTokenCount,
  };
}

function extractPlainTextFromParts(parts: readonly ProjectedPart[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (!part.thought && typeof part.text === 'string') {
      const trimmed = part.text.trim();
      if (trimmed) texts.push(trimmed);
    }
  }
  return texts.join('\n').trim();
}

function extractBaseFields(
  entry: Record<string, unknown>,
  fallbackSessionId: string,
  fallbackCwd: string,
  fallbackIso: string,
): {
  sessionId: string;
  cwd: string;
  version: string;
  timestamp: string;
  gitBranch?: string;
  promptId?: string;
  isSidechain?: boolean;
  agentId?: string;
  agentName?: string;
  agentColor?: string;
  forkedFrom?: { sessionId: string; messageUuid: string };
} {
  const forked = isPlainObject(entry['forkedFrom'])
    ? entry['forkedFrom']
    : undefined;
  const forkedFrom =
    forked &&
    typeof forked['sessionId'] === 'string' &&
    typeof forked['messageUuid'] === 'string'
      ? {
          sessionId: forked['sessionId'],
          messageUuid: forked['messageUuid'],
        }
      : undefined;

  return {
    sessionId: nonEmptyString(entry['sessionId']) ?? fallbackSessionId,
    cwd: nonEmptyString(entry['cwd']) ?? fallbackCwd,
    version: nonEmptyString(entry['version']) ?? 'harness',
    timestamp: normalizeTimestamp(entry['timestamp'], fallbackIso),
    ...(nonEmptyString(entry['gitBranch'])
      ? { gitBranch: entry['gitBranch'] as string }
      : {}),
    ...(nonEmptyString(entry['promptId'])
      ? { promptId: entry['promptId'] as string }
      : {}),
    ...(entry['isSidechain'] === true ? { isSidechain: true } : {}),
    ...(nonEmptyString(entry['agentId'])
      ? { agentId: entry['agentId'] as string }
      : {}),
    ...(nonEmptyString(entry['agentName'])
      ? { agentName: entry['agentName'] as string }
      : {}),
    ...(nonEmptyString(entry['agentColor'])
      ? { agentColor: entry['agentColor'] as string }
      : {}),
    ...(forkedFrom ? { forkedFrom } : {}),
  };
}

interface ParsedToolResultBlock {
  toolUseId: string;
  content: string;
  isError: boolean;
}

function partitionUserContent(
  rawContent: unknown,
  toolUseResult: unknown,
): {
  userParts: ProjectedPart[];
  toolResults: ParsedToolResultBlock[];
} {
  const userParts: ProjectedPart[] = [];
  const toolResults: ParsedToolResultBlock[] = [];

  if (typeof rawContent === 'string') {
    if (rawContent.length > 0) {
      userParts.push({ text: rawContent });
    }
    return { userParts, toolResults };
  }

  if (!Array.isArray(rawContent)) {
    return { userParts, toolResults };
  }

  for (const block of rawContent) {
    if (typeof block === 'string') {
      if (block.length > 0) {
        userParts.push({ text: block });
      }
      continue;
    }
    if (!isPlainObject(block)) continue;
    const blockType = block['type'];

    if (blockType === 'text' && typeof block['text'] === 'string') {
      if (block['text'].length > 0) {
        userParts.push({ text: block['text'] });
      }
      continue;
    }

    if (blockType === 'image' && isPlainObject(block['source'])) {
      const source = block['source'];
      if (
        source['type'] === 'base64' &&
        typeof source['media_type'] === 'string' &&
        typeof source['data'] === 'string'
      ) {
        userParts.push({
          inlineData: {
            mimeType: source['media_type'],
            data: source['data'],
          },
        });
      }
      continue;
    }

    if (
      blockType === 'tool_result' &&
      typeof block['tool_use_id'] === 'string' &&
      block['tool_use_id'].length > 0
    ) {
      toolResults.push({
        toolUseId: block['tool_use_id'],
        content: serializeToolResultContent(block['content'], toolUseResult),
        isError: block['is_error'] === true,
      });
    }
  }

  return { userParts, toolResults };
}

function convertAssistantContent(
  rawContent: unknown,
  toolNameByCallId: Map<string, string>,
): ProjectedPart[] {
  const parts: ProjectedPart[] = [];

  if (typeof rawContent === 'string') {
    if (rawContent.length > 0) {
      parts.push({ text: rawContent });
    }
    return parts;
  }

  if (!Array.isArray(rawContent)) {
    return parts;
  }

  for (const block of rawContent) {
    if (!isPlainObject(block)) continue;
    const blockType = block['type'];

    if (blockType === 'thinking' && typeof block['thinking'] === 'string') {
      if (block['thinking'].length > 0) {
        parts.push({ text: block['thinking'], thought: true });
      }
      continue;
    }

    if (blockType === 'text' && typeof block['text'] === 'string') {
      if (block['text'].length > 0) {
        parts.push({ text: block['text'] });
      }
      continue;
    }

    if (
      blockType === 'tool_use' &&
      typeof block['name'] === 'string' &&
      block['name'].length > 0
    ) {
      const id = nonEmptyString(block['id']);
      const name = block['name'];
      const args = isPlainObject(block['input']) ? block['input'] : {};
      if (id) {
        toolNameByCallId.set(id, name);
      }
      parts.push({
        functionCall: {
          ...(id ? { id } : {}),
          name,
          args,
        },
      });
    }
  }

  return parts;
}

function resolveActiveHarnessChainWithLeaf(
  entries: ReadonlyArray<Record<string, unknown>>,
): {
  readonly activeChain: Array<Record<string, unknown>>;
  readonly resolvedLeafUuid: string | null | undefined;
} {
  const messageByUuid = new Map<string, Record<string, unknown>>();
  let lastMainMessage: { uuid: string; index: number } | undefined;
  let lastAnyMessage: { uuid: string; index: number } | undefined;
  let lastActiveLeaf: { leafUuid: string | null; index: number } | undefined;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const type = entry['type'];

    if (type === 'active-leaf') {
      const rawLeaf = entry['leafUuid'];
      if (rawLeaf === null || typeof rawLeaf === 'string') {
        lastActiveLeaf = { leafUuid: rawLeaf, index: i };
      }
      continue;
    }

    if (
      type !== 'user' &&
      type !== 'assistant' &&
      type !== 'system' &&
      type !== 'attachment'
    ) {
      continue;
    }

    const uuid = nonEmptyString(entry['uuid']);
    if (!uuid) continue;

    messageByUuid.set(uuid, entry);
    const isConversationLeafCandidate =
      type === 'user' ||
      type === 'assistant' ||
      (type === 'system' && entry['subtype'] === 'compact_boundary');
    if (isConversationLeafCandidate) {
      lastAnyMessage = { uuid, index: i };
      if (entry['isSidechain'] !== true) {
        lastMainMessage = { uuid, index: i };
      }
    }
  }

  const defaultLeaf = lastMainMessage ?? lastAnyMessage;
  let resolvedLeafUuid: string | null | undefined;
  if (lastActiveLeaf !== undefined) {
    if (defaultLeaf && defaultLeaf.index > lastActiveLeaf.index) {
      resolvedLeafUuid = defaultLeaf.uuid;
    } else if (lastActiveLeaf.leafUuid === null) {
      resolvedLeafUuid = null;
    } else if (messageByUuid.has(lastActiveLeaf.leafUuid)) {
      resolvedLeafUuid = lastActiveLeaf.leafUuid;
    } else {
      resolvedLeafUuid = defaultLeaf?.uuid;
    }
  } else {
    resolvedLeafUuid = defaultLeaf?.uuid;
  }

  const reversedChain: Array<Record<string, unknown>> = [];
  if (typeof resolvedLeafUuid === 'string') {
    const visited = new Set<string>();
    let currentUuid: string | null | undefined = resolvedLeafUuid;
    while (typeof currentUuid === 'string' && !visited.has(currentUuid)) {
      visited.add(currentUuid);
      const entry = messageByUuid.get(currentUuid);
      if (!entry) break;
      reversedChain.push(entry);

      const parentUuid = entry['parentUuid'];
      if (typeof parentUuid === 'string' && messageByUuid.has(parentUuid)) {
        currentUuid = parentUuid;
        continue;
      }
      const logicalParentUuid = entry['logicalParentUuid'];
      if (
        entry['type'] === 'system' &&
        entry['subtype'] === 'compact_boundary' &&
        typeof logicalParentUuid === 'string' &&
        messageByUuid.has(logicalParentUuid)
      ) {
        currentUuid = logicalParentUuid;
        continue;
      }
      break;
    }
  }
  return { activeChain: reversedChain.reverse(), resolvedLeafUuid };
}

/**
 * Resolves the active conversation chain from raw Harness JSONL entry objects,
 * applying `active-leaf` rewinds, `parentUuid` links, and `compact_boundary`
 * `logicalParentUuid` links while keeping sidechain entries off the main leaf.
 */
export function resolveActiveHarnessChain(
  entries: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return resolveActiveHarnessChainWithLeaf(entries).activeChain;
}

/**
 * Pure projector: transforms Harness `TranscriptEntry[]` into legacy
 * `ChatRecord[]` along the active chain plus extracted session metadata.
 */
export function projectHarnessTranscript(
  entries: ReadonlyArray<Record<string, unknown>>,
  options: ProjectHarnessTranscriptOptions = {},
): ProjectedHarnessTranscript {
  const fallbackIso = options.fallbackTimestampIso ?? new Date(0).toISOString();

  let fileSessionId: string | undefined;
  let fileCwd: string | undefined;
  let gitBranch: string | undefined;
  let startTime: string | undefined;
  let title: string | undefined;
  let titleSource: ProjectedTitleSource | undefined;
  let lastPromptMeta: string | undefined;
  let runtimeModel: string | undefined;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry) continue;
    const type = entry['type'];

    const entrySessionId = nonEmptyString(entry['sessionId']);
    if (!fileSessionId && entrySessionId) {
      fileSessionId = entrySessionId;
    }

    if (type === 'custom-title') {
      const customTitle = nonEmptyString(entry['customTitle']);
      if (customTitle) {
        title = customTitle;
        titleSource = 'manual';
      }
      continue;
    }

    if (type === 'ai-title') {
      const aiTitle = nonEmptyString(entry['aiTitle']);
      if (aiTitle) {
        title = aiTitle;
        titleSource = 'auto';
      }
      continue;
    }

    if (type === 'last-prompt') {
      const prompt = nonEmptyString(entry['lastPrompt']);
      if (prompt) {
        lastPromptMeta = prompt;
      }
      continue;
    }

    if (type === 'runtime-config') {
      const model = nonEmptyString(entry['model']);
      if (model) {
        runtimeModel = model;
      }
      continue;
    }

    if (
      type !== 'user' &&
      type !== 'assistant' &&
      type !== 'system' &&
      type !== 'attachment'
    ) {
      continue;
    }

    const uuid = nonEmptyString(entry['uuid']);
    if (!uuid) continue;

    if (!fileCwd) {
      const entryCwd = nonEmptyString(entry['cwd']);
      if (entryCwd) fileCwd = entryCwd;
    }
    if (!gitBranch) {
      const entryBranch = nonEmptyString(entry['gitBranch']);
      if (entryBranch) gitBranch = entryBranch;
    }
    if (!startTime) {
      const entryTs = entry['timestamp'];
      if (typeof entryTs === 'string' && Number.isFinite(Date.parse(entryTs))) {
        startTime = entryTs;
      }
    }
  }

  const { activeChain, resolvedLeafUuid } =
    resolveActiveHarnessChainWithLeaf(entries);

  const effectiveSessionId = fileSessionId ?? options.fallbackSessionId ?? '';
  const effectiveCwd = fileCwd ?? options.fallbackCwd ?? '';
  const records: ProjectedChatRecord[] = [];
  const toolNameByCallId = new Map<string, string>();
  let lastProjectedUuid: string | null = null;
  let firstPrompt: string | undefined;
  let lastUserPromptText: string | undefined;
  let lastUserPromptAt: string | undefined;
  let lastAssistantModel: string | undefined;

  const consumedCompactSummaryIndices = new Set<number>();

  for (let chainIdx = 0; chainIdx < activeChain.length; chainIdx++) {
    if (consumedCompactSummaryIndices.has(chainIdx)) continue;
    const entry = activeChain[chainIdx]!;
    const type = entry['type'];
    const uuid = entry['uuid'] as string;
    const base = extractBaseFields(
      entry,
      effectiveSessionId,
      effectiveCwd,
      fallbackIso,
    );

    if (type === 'user') {
      const message = isPlainObject(entry['message'])
        ? entry['message']
        : undefined;
      if (!message) continue;

      const { userParts, toolResults } = partitionUserContent(
        message['content'],
        entry['toolUseResult'],
      );

      for (let i = 0; i < toolResults.length; i++) {
        const tr = toolResults[i]!;
        const recUuid =
          i === 0 && userParts.length === 0 ? uuid : `${uuid}:tool_result:${i}`;
        const toolName = toolNameByCallId.get(tr.toolUseId) ?? 'tool';
        records.push({
          uuid: recUuid,
          parentUuid: lastProjectedUuid,
          ...base,
          type: 'tool_result',
          message: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: tr.toolUseId,
                  name: toolName,
                  response: tr.isError
                    ? { error: tr.content }
                    : { output: tr.content },
                },
              },
            ],
          },
          toolCallResult: {
            callId: tr.toolUseId,
            status: tr.isError ? 'error' : 'success',
            resultDisplay: tr.content,
            ...(tr.isError ? { error: { message: tr.content } } : {}),
          },
        });
        lastProjectedUuid = recUuid;
      }

      // Skip hidden internal meta user entries and compact summary user
      // entries (folded into the preceding compact_boundary chat_compression).
      if (
        userParts.length > 0 &&
        entry['isMeta'] !== true &&
        entry['isCompactSummary'] !== true
      ) {
        const recUuid = toolResults.length > 0 ? `${uuid}:user` : uuid;
        records.push({
          uuid: recUuid,
          parentUuid: lastProjectedUuid,
          ...base,
          // In Harness transcripts, the user message's `uuid` is the ACP
          // `messageId` (the daemon's promptId) and the file-history/rewind
          // key, whereas Harness's internal `entry.promptId` is a separate
          // random UUID generated per runner turn.
          daemonPromptId: uuid,
          type: 'user',
          message: {
            role: 'user',
            parts: userParts,
          },
        });
        lastProjectedUuid = recUuid;

        const plain = extractPlainTextFromParts(userParts);
        if (plain) {
          if (firstPrompt === undefined) firstPrompt = plain;
          lastUserPromptText = plain;
        }
        if (
          typeof entry['timestamp'] === 'string' &&
          Number.isFinite(Date.parse(entry['timestamp']))
        ) {
          lastUserPromptAt = entry['timestamp'];
        }
      }
      continue;
    }

    if (type === 'assistant') {
      const message = isPlainObject(entry['message'])
        ? entry['message']
        : undefined;
      if (!message) continue;

      const parts = convertAssistantContent(
        message['content'],
        toolNameByCallId,
      );
      if (parts.length === 0) continue;

      const model = nonEmptyString(message['model']) ?? runtimeModel;
      if (model) {
        lastAssistantModel = model;
      }
      const usageMetadata = mapHarnessUsage(message['usage']);

      records.push({
        uuid,
        parentUuid: lastProjectedUuid,
        ...base,
        type: 'assistant',
        ...(model ? { model } : {}),
        ...(usageMetadata ? { usageMetadata } : {}),
        message: {
          role: 'model',
          parts,
        },
      });
      lastProjectedUuid = uuid;
      continue;
    }

    if (type === 'system') {
      const subtype = entry['subtype'];
      if (subtype === 'compact_boundary') {
        const compactMeta = isPlainObject(entry['compactMetadata'])
          ? entry['compactMetadata']
          : undefined;
        let compressedHistory: Array<{
          role: 'user' | 'model';
          parts: ProjectedPart[];
        }> = [];
        for (
          let nextIdx = chainIdx + 1;
          nextIdx < activeChain.length;
          nextIdx++
        ) {
          const candidate = activeChain[nextIdx]!;
          const candidateType = candidate['type'];
          if (candidateType === 'attachment') continue;
          if (candidateType === 'user' && candidate['isMeta'] === true) {
            continue;
          }
          if (
            candidateType === 'user' &&
            candidate['isCompactSummary'] === true
          ) {
            const candidateMsg = isPlainObject(candidate['message'])
              ? candidate['message']
              : undefined;
            const { userParts } = candidateMsg
              ? partitionUserContent(
                  candidateMsg['content'],
                  candidate['toolUseResult'],
                )
              : { userParts: [] };
            if (userParts.length > 0) {
              compressedHistory = [
                { role: 'user', parts: userParts },
                {
                  role: 'model',
                  parts: [
                    { text: 'Got it. Thanks for the additional context!' },
                  ],
                },
              ];
            }
            consumedCompactSummaryIndices.add(nextIdx);
          }
          break;
        }
        records.push({
          uuid,
          parentUuid: lastProjectedUuid,
          ...base,
          type: 'system',
          subtype: 'chat_compression',
          systemPayload: {
            info: {
              originalTokenCount:
                typeof compactMeta?.['preTokens'] === 'number'
                  ? compactMeta['preTokens']
                  : 0,
              ...(typeof compactMeta?.['postTokens'] === 'number'
                ? { newTokenCount: compactMeta['postTokens'] }
                : {}),
              compressionStatus: 1,
              triggerReason:
                compactMeta?.['trigger'] === 'manual'
                  ? 'manual'
                  : 'token_limit',
            },
            compressedHistory,
          },
        });
        lastProjectedUuid = uuid;
      }
    }
  }

  const resolvedStartTime =
    records[0]?.timestamp ?? startTime ?? options.fallbackTimestampIso;

  const metadata: ProjectedHarnessMetadata = {
    ...(fileSessionId ? { sessionId: fileSessionId } : {}),
    ...(fileCwd ? { cwd: fileCwd } : {}),
    ...(gitBranch ? { gitBranch } : {}),
    ...(resolvedStartTime ? { startTime: resolvedStartTime } : {}),
    ...(firstPrompt !== undefined
      ? { firstPrompt }
      : lastPromptMeta !== undefined
        ? { firstPrompt: lastPromptMeta }
        : {}),
    ...(lastPromptMeta !== undefined
      ? { lastPrompt: lastPromptMeta }
      : lastUserPromptText !== undefined
        ? { lastPrompt: lastUserPromptText }
        : {}),
    ...(lastUserPromptAt !== undefined ? { lastUserPromptAt } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(titleSource !== undefined ? { titleSource } : {}),
    ...((lastAssistantModel ?? runtimeModel)
      ? { model: lastAssistantModel ?? runtimeModel }
      : {}),
    ...(resolvedLeafUuid !== undefined ? { leafUuid: resolvedLeafUuid } : {}),
  };

  return {
    records,
    metadata,
    complete: true,
  };
}

/**
 * Parses a Harness JSONL string and projects it into legacy `ChatRecord[]` +
 * metadata.
 */
export function parseHarnessTranscriptJsonl(
  text: string,
  options: ProjectHarnessTranscriptOptions = {},
): ProjectedHarnessTranscript {
  const entries: Array<Record<string, unknown>> = [];
  let complete = true;

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const parsed = parseJsonLineObjects(trimmed);
    if (!parsed.complete) {
      complete = false;
    }
    for (const obj of parsed.objects) {
      entries.push(obj);
    }
  }

  const projected = projectHarnessTranscript(entries, options);
  return {
    records: projected.records,
    metadata: projected.metadata,
    complete,
  };
}
