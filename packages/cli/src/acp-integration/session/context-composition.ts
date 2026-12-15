/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import type { Content, Part } from '@google/genai';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import { getMainSessionBaseSystemPrompt } from '@qwen-code/qwen-code-core/core/client.js';
import {
  DATE_REMINDER_METADATA,
  RETAINED_COMPACTION_TAIL_REMINDER,
  SYSTEM_REMINDER_CLOSE,
  SYSTEM_REMINDER_OPEN,
  getStartupContextLength,
  isSkillListingReminder,
  isSystemReminderContent,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { DEFAULT_TOKEN_LIMIT } from '@qwen-code/qwen-code-core/core/tokenLimits.js';
import { redactUrlCredentials } from '@qwen-code/qwen-code-core/extension/redaction.js';
import { formatContextFileDisplayPath } from '@qwen-code/qwen-code-core/memory/memoryDiscovery.js';
import {
  isAutoMemoryRecallPart,
  withoutAutoMemorySnapshots,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
import { PERMISSION_CONTEXT_METADATA } from '@qwen-code/qwen-code-core/core/permission-context.js';
import { buildOmniMediaGuidanceSection } from '@qwen-code/qwen-code-core/omni/media-guidance.js';
import type { ChatCompressionRecordPayload } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import { resolveSlimmingConfig } from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import {
  RESUME_TRAILER,
  stripCompactionTranscriptHint,
} from '@qwen-code/qwen-code-core/services/compaction-transcript-hint.js';
import { REATTACH_BOUNDARY_METADATA } from '@qwen-code/qwen-code-core/services/image-payload-references.js';
import {
  MICROCOMPACT_CLEARED_MESSAGE,
  isClearedMediaPlaceholder,
  isPrunedToolResultPlaceholder,
} from '@qwen-code/qwen-code-core/services/microcompaction/microcompact.js';
import { stripAnalysisBlock } from '@qwen-code/qwen-code-core/services/postCompactAttachments.js';
import { getApiHistoryPromptId } from '@qwen-code/qwen-code-core/services/session-api-history.js';
import { estimateContextTextTokens } from '@qwen-code/qwen-code-core/services/tokenEstimation.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import {
  STATUS_SCHEMA_VERSION,
  type ServeContextCompositionCompressionInfo,
  type ServeContextCompositionPromptLayer,
  type ServeContextCompositionStartupItem,
  type ServeContextCompositionTurnItem,
  type ServeSessionContextComposition,
  type ServeSessionContextCompositionStatus,
} from '@qwen-code/acp-bridge/status';
import { getSanitizedExtensionDisplayName } from '../../utils/extension-mention.js';

const MAX_STARTUP_CONTENT_CHARS = 6_000;
const MAX_SUMMARY_CHARS = 8_000;
const MAX_TURN_PREVIEW_CHARS = 600;
const MAX_TURNS = 100;
const MAX_TOOL_NAMES_PER_TURN = 16;
const MAX_FILE_PATHS_PER_LAYER = 40;
const MAX_SERVER_NAMES = 40;

const REDACTED_PLACEHOLDER = '[REDACTED]';
const REDACTED_PRIVATE_KEY_PLACEHOLDER = '[REDACTED_PRIVATE_KEY]';

const ALREADY_REDACTED_RE =
  /^(?:\[REDACTED(?:_PRIVATE_KEY)?\]|\*{3}REDACTED\*{3}|<redacted>)$/i;

const PEM_CLOSED_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_UNCLOSED_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const AUTH_HEADER_RE =
  /\b((?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+|(?:X-API-Key|Api-Key|X-Auth-Token|Cookie|Set-Cookie)\s*:\s*)([^\r\n'"`,;]+)/gi;
const BEARER_TOKEN_RE = /\b(Bearer\s+|Basic\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const KNOWN_SECRET_TOKEN_RE =
  /\b(?:(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9_-]{12,}|sk-(?:proj-|ant-|or-v1-)?[A-Za-z0-9_-]{16,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g;
const SECRET_ASSIGNMENT_RE =
  /\b([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|password|passwd|pwd)["']?\s*[:=]\s*)(["']?)([^\s"'`,;{}[\]()]{6,})\2/gi;

const CONTEXT_BLOCK_RE =
  /--- Context from: (.+?) ---\n([\s\S]*?)--- End of Context from: \1 ---/g;

export interface RedactionResult {
  text: string;
  redactedCount: number;
}

export function redactCompositionSecrets(input: string): RedactionResult {
  if (!input) return { text: input, redactedCount: 0 };

  let redactedCount = 0;

  // 1. URL credentials (uses WHATWG URL parser + whitespace-aware fallback).
  const beforeUrlTokens = (input.match(/\*{3}REDACTED\*{3}/g) ?? []).length;
  let text = redactUrlCredentials(input);
  const afterUrlTokens = (text.match(/\*{3}REDACTED\*{3}/g) ?? []).length;
  if (afterUrlTokens > beforeUrlTokens) {
    redactedCount += afterUrlTokens - beforeUrlTokens;
  } else if (text !== input) {
    redactedCount += 1;
  }

  // 2. PEM private keys (closed and unclosed).
  text = text.replace(PEM_CLOSED_RE, () => {
    redactedCount += 1;
    return REDACTED_PRIVATE_KEY_PLACEHOLDER;
  });
  text = text.replace(PEM_UNCLOSED_RE, () => {
    redactedCount += 1;
    return REDACTED_PRIVATE_KEY_PLACEHOLDER;
  });

  // 3. Authorization headers before bare Bearer tokens to avoid partial overlap.
  text = text.replace(AUTH_HEADER_RE, (full, prefix: string, value: string) => {
    if (ALREADY_REDACTED_RE.test(value)) return full;
    redactedCount += 1;
    return `${prefix}${REDACTED_PLACEHOLDER}`;
  });

  text = text.replace(
    BEARER_TOKEN_RE,
    (full, prefix: string, value: string) => {
      if (ALREADY_REDACTED_RE.test(value)) return full;
      redactedCount += 1;
      return `${prefix}${REDACTED_PLACEHOLDER}`;
    },
  );

  // 4. Known API key / token / JWT shapes.
  text = text.replace(KNOWN_SECRET_TOKEN_RE, () => {
    redactedCount += 1;
    return REDACTED_PLACEHOLDER;
  });

  // 5. Generic secret assignments (api_key=..., password: ..., etc.).
  text = text.replace(
    SECRET_ASSIGNMENT_RE,
    (full, prefix: string, quote: string, value: string) => {
      if (ALREADY_REDACTED_RE.test(value)) return full;
      redactedCount += 1;
      return `${prefix}${quote}${REDACTED_PLACEHOLDER}${quote}`;
    },
  );

  return { text, redactedCount };
}

export function stripInternalEnvelopeBlocks(input: string): string {
  if (!input) return '';
  let text = stripAnalysisBlock(input);
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gi, '');
  text = text.replace(/<system-reminder>[\s\S]*$/gi, '');
  text = text.replace(
    /<qwen:[a-z0-9_-]+(?:\s[^>]*)?>[\s\S]*?<\/qwen:[a-z0-9_-]+>\s*/gi,
    '',
  );
  text = text.replace(/<qwen:[a-z0-9_-]+(?:\s[^>]*)?>[\s\S]*$/gi, '');
  text = text.replace(
    /<task-notification>[\s\S]*?<\/task-notification>\s*/gi,
    '',
  );
  text = text.replace(/<task-notification>[\s\S]*$/gi, '');
  text = text.replace(
    /<plan-mode-active>[\s\S]*?<\/plan-mode-active>\s*/gi,
    '',
  );
  text = text.replace(/<plan-mode-active>[\s\S]*$/gi, '');
  text = text.replace(
    /<background-tasks>[\s\S]*?<\/background-tasks>\s*/gi,
    '',
  );
  text = text.replace(/<background-tasks>[\s\S]*$/gi, '');
  text = text.replace(
    /<available_skills>[\s\S]*?<\/available_skills>\s*/gi,
    '',
  );
  text = text.replace(/<available_skills>[\s\S]*$/gi, '');
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

function truncateText(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars).trimEnd()}…`, truncated: true };
}

function unwrapSystemReminder(text: string): string {
  const trimmed = text.trim();
  if (
    trimmed.startsWith(SYSTEM_REMINDER_OPEN) &&
    trimmed.endsWith(SYSTEM_REMINDER_CLOSE)
  ) {
    return trimmed
      .slice(SYSTEM_REMINDER_OPEN.length, -SYSTEM_REMINDER_CLOSE.length)
      .trim();
  }
  return trimmed;
}

function extensionContextFileOwners(
  config: Config,
  workingDir: string,
): Map<string, string> {
  const owners = new Map<string, string>();
  for (const extension of config.getActiveExtensions?.() ?? []) {
    const displayName = getSanitizedExtensionDisplayName(extension);
    for (const contextFile of extension.contextFiles ?? []) {
      const absolutePath = path.resolve(workingDir, contextFile);
      const fileLabel = formatContextFileDisplayPath(
        absolutePath,
        extension.path,
      );
      owners.set(absolutePath, `${displayName} · ${fileLabel}`);
    }
  }
  return owners;
}

function extractInstructionFileLabels(
  config: Config,
  userMemory: string,
  redactionStats: ServeSessionContextComposition['redactionStats'],
): { fileCount: number; filePaths: string[]; tokens: number } {
  if (!userMemory.trim()) return { fileCount: 0, filePaths: [], tokens: 0 };
  const workingDir = config.getTargetDir?.() || process.cwd();
  const owners = extensionContextFileOwners(config, workingDir);
  const paths: string[] = [];
  let tokens = 0;

  CONTEXT_BLOCK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CONTEXT_BLOCK_RE.exec(userMemory)) !== null) {
    const rawPath = match[1]!;
    const body = match[2]!;
    const abs = path.resolve(workingDir, rawPath);
    const label =
      owners.get(abs) ?? formatContextFileDisplayPath(abs, workingDir);
    const redacted = redactCompositionSecrets(label);
    redactionStats.secretsRedactedCount += redacted.redactedCount;
    paths.push(redacted.text);
    tokens += estimateContextTextTokens(body);
  }

  if (paths.length === 0) {
    tokens = estimateContextTextTokens(userMemory);
    for (const rawPath of config.getContextFilePaths?.() ?? []) {
      const abs = path.resolve(workingDir, rawPath);
      const label =
        owners.get(abs) ?? formatContextFileDisplayPath(abs, workingDir);
      const redacted = redactCompositionSecrets(label);
      redactionStats.secretsRedactedCount += redacted.redactedCount;
      paths.push(redacted.text);
    }
  }

  return {
    fileCount: paths.length,
    filePaths: paths.slice(0, MAX_FILE_PATHS_PER_LAYER),
    tokens,
  };
}

function buildSystemPromptSection(
  config: Config,
  redactionStats: ServeSessionContextComposition['redactionStats'],
): ServeSessionContextComposition['systemPrompt'] {
  const layers: ServeContextCompositionPromptLayer[] = [];

  const fullBaseText = getMainSessionBaseSystemPrompt(config);
  const fullBaseTokens = estimateContextTextTokens(fullBaseText);
  const hasCustomOverride = Boolean(config.getSystemPrompt?.()?.trim());
  const outputStyle = config.getOutputStyle?.();
  const styleTokens =
    !hasCustomOverride && outputStyle?.prompt
      ? Math.min(fullBaseTokens, estimateContextTextTokens(outputStyle.prompt))
      : 0;
  const coreBaseTokens = Math.max(0, fullBaseTokens - styleTokens);

  layers.push({
    id: 'base',
    sourceKind: hasCustomOverride ? 'custom_system' : 'builtin_system',
    cacheTier: 'stable',
    estimatedTokens: coreBaseTokens,
    accuracy: 'estimated',
    visibility: 'metadata_only',
    meta: {
      customOverride: hasCustomOverride,
      sandboxActive: Boolean(config.getSandbox?.()),
    },
  });
  redactionStats.internalLayersWithheld += 1;

  if (!hasCustomOverride && outputStyle) {
    const redactedDesc = outputStyle.description
      ? redactCompositionSecrets(outputStyle.description)
      : undefined;
    if (redactedDesc) {
      redactionStats.secretsRedactedCount += redactedDesc.redactedCount;
    }
    layers.push({
      id: 'output_style',
      sourceKind: 'output_style',
      cacheTier: 'stable',
      sourceLabel: outputStyle.name,
      estimatedTokens: styleTokens,
      accuracy: 'estimated',
      visibility: 'metadata_only',
      meta: {
        styleName: outputStyle.name,
        ...(redactedDesc?.text ? { styleDescription: redactedDesc.text } : {}),
        keepCodingInstructions: outputStyle.keepCodingInstructions,
      },
    });
    redactionStats.internalLayersWithheld += 1;
  }

  const mediaGuidance = buildOmniMediaGuidanceSection(config) ?? '';
  if (mediaGuidance.trim().length > 0) {
    layers.push({
      id: 'media_guidance',
      sourceKind: 'media_guidance',
      cacheTier: 'stable',
      estimatedTokens: estimateContextTextTokens(mediaGuidance),
      accuracy: 'estimated',
      visibility: 'metadata_only',
    });
    redactionStats.internalLayersWithheld += 1;
  }

  const userMemory = config.getUserMemory?.() ?? '';
  const {
    fileCount,
    filePaths,
    tokens: instructionTokens,
  } = extractInstructionFileLabels(config, userMemory, redactionStats);
  if (instructionTokens > 0 || fileCount > 0) {
    layers.push({
      id: 'instruction_files',
      sourceKind: 'instruction_files',
      cacheTier: 'context',
      estimatedTokens: instructionTokens,
      accuracy: 'estimated',
      visibility: 'metadata_only',
      meta: {
        fileCount,
        filePaths,
      },
    });
  }

  const appendPrompt = config.getAppendSystemPrompt?.() ?? '';
  if (appendPrompt.trim().length > 0) {
    layers.push({
      id: 'append_prompt',
      sourceKind: 'append_system',
      cacheTier: 'context',
      estimatedTokens: estimateContextTextTokens(appendPrompt),
      accuracy: 'estimated',
      visibility: 'metadata_only',
    });
    redactionStats.internalLayersWithheld += 1;
  }

  const autoMemoryPrompt = config.getAutoMemoryPrompt?.() ?? '';
  if (autoMemoryPrompt.trim().length > 0) {
    layers.push({
      id: 'auto_memory',
      sourceKind: 'auto_memory',
      cacheTier: 'volatile',
      estimatedTokens: estimateContextTextTokens(autoMemoryPrompt),
      accuracy: 'estimated',
      visibility: 'metadata_only',
    });
    redactionStats.internalLayersWithheld += 1;
  }

  const estimatedTokens = layers.reduce(
    (sum, layer) => sum + layer.estimatedTokens,
    0,
  );

  return {
    estimatedTokens,
    accuracy: 'estimated',
    layers,
  };
}

function extractFencedTextBlock(body: string): string | undefined {
  const openMatch = /```(?:text)?\n/.exec(body);
  if (!openMatch) return undefined;
  const contentStart = openMatch.index + openMatch[0].length;
  const closeIdx = body.lastIndexOf('\n```');
  if (closeIdx < contentStart) return undefined;
  return body.slice(contentStart, closeIdx).trim() || undefined;
}

function extractMcpServerNames(body: string): string[] {
  const names: string[] = [];
  for (const match of body.matchAll(/^###\s+(.+)$/gm)) {
    const name = match[1]?.trim();
    if (name && !names.includes(name)) {
      names.push(name);
      if (names.length >= MAX_SERVER_NAMES) break;
    }
  }
  return names;
}

function countDeferredTools(body: string): number {
  let count = 0;
  for (const line of body.split('\n')) {
    if (/^\s*-\s+"[^"]+"/.test(line)) {
      count += 1;
    }
  }
  return count;
}

function buildStartupContextSection(
  config: Config,
  activeHistoryAvailable: boolean,
  preludeEntries: readonly Content[],
  redactionStats: ServeSessionContextComposition['redactionStats'],
): ServeSessionContextComposition['startupContext'] {
  const skipped = Boolean(config.getSkipStartupContext?.());
  if (!activeHistoryAvailable) {
    return {
      estimatedTokens: 0,
      accuracy: 'unavailable',
      skipped,
      items: [],
    };
  }

  const items: ServeContextCompositionStartupItem[] = [];
  let itemIndex = 0;

  for (const content of preludeEntries) {
    for (const part of content.parts ?? []) {
      const rawText = part.text;
      if (typeof rawText !== 'string' || !rawText.trim()) continue;
      // Skills listing is billed under P0's `skills` category, not `startupContext`.
      if (isSkillListingReminder(rawText)) continue;

      const estimatedTokens = estimateContextTextTokens(rawText);
      const unwrapped = unwrapSystemReminder(rawText);
      const markedDate =
        typeof part.partMetadata?.[DATE_REMINDER_METADATA] === 'string'
          ? (part.partMetadata[DATE_REMINDER_METADATA] as string)
          : undefined;
      const id = `startup-${itemIndex++}`;

      if (
        content.role === 'model' &&
        unwrapped === 'Got it. Thanks for the context!'
      ) {
        items.push({
          id,
          sourceKind: 'unknown_prelude',
          label: 'Prelude acknowledgement',
          estimatedTokens,
          accuracy: 'estimated',
          visibility: 'metadata_only',
        });
        redactionStats.internalLayersWithheld += 1;
        continue;
      }

      if (
        unwrapped.startsWith("Today's date is ") &&
        (unwrapped.includes('working in the directory') ||
          unwrapped.includes('working in the following directories') ||
          unwrapped.includes('isolated execution environment') ||
          unwrapped.includes('Qwen Code version:') ||
          unwrapped.includes('My operating system is:'))
      ) {
        const redacted = redactCompositionSecrets(unwrapped);
        redactionStats.secretsRedactedCount += redacted.redactedCount;
        const bounded = truncateText(redacted.text, MAX_STARTUP_CONTENT_CHARS);
        items.push({
          id,
          sourceKind: 'environment',
          label: 'Environment context',
          estimatedTokens,
          accuracy: 'estimated',
          visibility: 'user_visible',
          ...(markedDate ? { meta: { announcedDate: markedDate } } : {}),
          content: bounded.text,
          ...(bounded.truncated ? { contentTruncated: true } : {}),
        });
        continue;
      }

      if (unwrapped.startsWith('Git snapshot at conversation start.')) {
        const fenced = extractFencedTextBlock(unwrapped);
        if (fenced) {
          const redacted = redactCompositionSecrets(fenced);
          redactionStats.secretsRedactedCount += redacted.redactedCount;
          const bounded = truncateText(
            redacted.text,
            MAX_STARTUP_CONTENT_CHARS,
          );
          items.push({
            id,
            sourceKind: 'git_snapshot',
            label: 'Git snapshot',
            estimatedTokens,
            accuracy: 'estimated',
            visibility: 'user_visible',
            content: bounded.text,
            ...(bounded.truncated ? { contentTruncated: true } : {}),
          });
        } else {
          items.push({
            id,
            sourceKind: 'git_snapshot',
            label: 'Git snapshot',
            estimatedTokens,
            accuracy: 'estimated',
            visibility: 'metadata_only',
          });
          redactionStats.internalLayersWithheld += 1;
        }
        continue;
      }

      if (
        unwrapped.startsWith(
          'The text below was supplied by the MCP server.',
        ) ||
        unwrapped.startsWith('The text below was supplied by the MCP servers.')
      ) {
        const serverNames = extractMcpServerNames(unwrapped);
        items.push({
          id,
          sourceKind: 'mcp_instructions',
          label: 'MCP server instructions',
          estimatedTokens,
          accuracy: 'estimated',
          visibility: 'metadata_only',
          ...(serverNames.length > 0 ? { meta: { serverNames } } : {}),
        });
        redactionStats.internalLayersWithheld += 1;
        continue;
      }

      if (unwrapped.startsWith('The following tools are reachable through')) {
        const toolCount = countDeferredTools(unwrapped);
        items.push({
          id,
          sourceKind: 'deferred_tools',
          label: 'Deferred tools index',
          estimatedTokens,
          accuracy: 'estimated',
          visibility: 'metadata_only',
          ...(toolCount > 0 ? { meta: { toolCount } } : {}),
        });
        redactionStats.internalLayersWithheld += 1;
        continue;
      }

      if (markedDate) {
        items.push({
          id,
          sourceKind: 'date_reminder',
          label: 'Date context',
          estimatedTokens,
          accuracy: 'estimated',
          visibility: 'user_visible',
          meta: { announcedDate: markedDate },
          content: markedDate,
        });
        continue;
      }

      // Fail-closed: any unrecognized prelude entry stays metadata-only.
      items.push({
        id,
        sourceKind: 'unknown_prelude',
        label: 'Host startup context',
        estimatedTokens,
        accuracy: 'estimated',
        visibility: 'metadata_only',
      });
      redactionStats.internalLayersWithheld += 1;
    }
  }

  const estimatedTokens = items.reduce(
    (sum, item) => sum + item.estimatedTokens,
    0,
  );

  return {
    estimatedTokens,
    accuracy: 'estimated',
    skipped,
    items,
  };
}

function estimatePartTokensForContent(
  part: Part,
  imageTokenEstimate: number,
): number {
  if (typeof part.text === 'string') {
    return estimateContextTextTokens(part.text);
  }
  if (part.inlineData || part.fileData) {
    return imageTokenEstimate;
  }
  if (part.functionCall) {
    return estimateContextTextTokens(JSON.stringify(part.functionCall));
  }
  if (part.functionResponse) {
    const response = part.functionResponse;
    let tokens = estimateContextTextTokens(
      JSON.stringify({
        id: response.id,
        name: response.name,
        response: response.response,
      }),
    );
    const nested = (response as { parts?: unknown }).parts;
    if (Array.isArray(nested)) {
      for (const inner of nested as Part[]) {
        if (inner.inlineData || inner.fileData) {
          tokens += imageTokenEstimate;
        } else if (typeof inner.text === 'string') {
          tokens += estimateContextTextTokens(inner.text);
        }
      }
    }
    return tokens;
  }
  return 0;
}

function stripResumeTrailer(text: string): string {
  const trailer = RESUME_TRAILER.trim();
  let result = text.trim();
  if (trailer && result.endsWith(trailer)) {
    result = result.slice(0, -trailer.length).trim();
  }
  return result;
}

async function readCompressionTranscriptStats(config: Config): Promise<{
  compressionCount?: number;
  lastCompression?: ServeContextCompositionCompressionInfo['lastCompression'];
}> {
  const recorder = config.getChatRecordingService?.();
  if (!recorder?.readActiveTranscriptChain) return {};
  try {
    const chain = await recorder.readActiveTranscriptChain();
    let compressionCount = 0;
    let lastCompression:
      | ServeContextCompositionCompressionInfo['lastCompression']
      | undefined;
    for (const record of chain) {
      if (record.type === 'system' && record.subtype === 'chat_compression') {
        compressionCount += 1;
        const payload = record.systemPayload as
          | ChatCompressionRecordPayload
          | undefined;
        if (payload?.info) {
          lastCompression = {
            ...(typeof record.timestamp === 'string'
              ? { timestamp: record.timestamp }
              : {}),
            ...(typeof payload.info.originalTokenCount === 'number'
              ? { originalTokenCount: payload.info.originalTokenCount }
              : {}),
            ...(typeof payload.info.newTokenCount === 'number'
              ? { newTokenCount: payload.info.newTokenCount }
              : {}),
            accuracy:
              payload.info.newTokenCountIsEstimated === false
                ? 'actual'
                : 'estimated',
          };
        }
      }
    }
    return {
      ...(compressionCount > 0 ? { compressionCount } : {}),
      ...(lastCompression ? { lastCompression } : {}),
    };
  } catch {
    return {};
  }
}

async function buildCompressionSection(
  config: Config,
  activeHistoryAvailable: boolean,
  history: readonly Content[],
  preludeLength: number,
  totalPrefixLength: number,
  imageTokenEstimate: number,
  redactionStats: ServeSessionContextComposition['redactionStats'],
): Promise<ServeContextCompositionCompressionInfo> {
  const isCompressed = totalPrefixLength > preludeLength;
  if (!isCompressed) {
    return {
      isCompressed: false,
      accuracy: activeHistoryAvailable ? 'estimated' : 'unavailable',
      summaryEstimatedTokens: 0,
      attachmentsEstimatedTokens: 0,
      restoredAttachmentCount: 0,
      hasRetainedTail: false,
      visibility: 'unavailable',
    };
  }

  const compressedSlice = history.slice(preludeLength, totalPrefixLength);
  const summaryEntry = compressedSlice[0];
  const ackEntry = compressedSlice[1];
  const extraEntries = compressedSlice.slice(2);

  let summaryEstimatedTokens = 0;
  for (const entry of [summaryEntry, ackEntry]) {
    for (const part of entry?.parts ?? []) {
      summaryEstimatedTokens += estimatePartTokensForContent(
        part,
        imageTokenEstimate,
      );
    }
  }

  let attachmentsEstimatedTokens = 0;
  let restoredAttachmentCount = 0;
  let hasRetainedTail = false;
  for (const entry of extraEntries) {
    for (const part of entry.parts ?? []) {
      attachmentsEstimatedTokens += estimatePartTokensForContent(
        part,
        imageTokenEstimate,
      );
      if (part.text === RETAINED_COMPACTION_TAIL_REMINDER) {
        hasRetainedTail = true;
      } else if (
        part.inlineData ||
        part.fileData ||
        (typeof part.text === 'string' &&
          !part.text.startsWith('<plan-mode-active>') &&
          !part.text.startsWith('<background-tasks>'))
      ) {
        restoredAttachmentCount += 1;
      }
    }
  }

  const rawSummary = (summaryEntry?.parts ?? [])
    .filter((part) => (part as { thought?: boolean }).thought !== true)
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n\n');

  const cleanedSummary = stripInternalEnvelopeBlocks(
    stripResumeTrailer(
      stripCompactionTranscriptHint(stripAnalysisBlock(rawSummary)),
    ),
  )
    .replace(/^<state_snapshot>\s*/i, '')
    .replace(/\s*<\/state_snapshot>$/i, '')
    .trim();

  let summaryContent: string | undefined;
  let summaryTruncated = false;
  if (cleanedSummary && cleanedSummary !== '[Summary unavailable]') {
    const redacted = redactCompositionSecrets(cleanedSummary);
    redactionStats.secretsRedactedCount += redacted.redactedCount;
    const bounded = truncateText(redacted.text, MAX_SUMMARY_CHARS);
    summaryContent = bounded.text;
    summaryTruncated = bounded.truncated;
  }

  const transcriptStats = await readCompressionTranscriptStats(config);

  return {
    isCompressed: true,
    accuracy: 'compressed',
    summaryEstimatedTokens,
    attachmentsEstimatedTokens,
    restoredAttachmentCount,
    hasRetainedTail,
    ...transcriptStats,
    visibility: summaryContent ? 'user_visible' : 'unavailable',
    ...(summaryContent !== undefined ? { summaryContent } : {}),
    ...(summaryTruncated ? { summaryTruncated: true } : {}),
  };
}

function isToolResponseOnlyContent(content: Content): boolean {
  const parts = content.parts ?? [];
  return (
    content.role === 'user' &&
    parts.length > 0 &&
    parts.every((part) => Boolean(part.functionResponse))
  );
}

function isPartMicrocompacted(part: Part): boolean {
  if (
    typeof part.text === 'string' &&
    isClearedMediaPlaceholder(part.text.trim())
  ) {
    return true;
  }
  const output = (
    part.functionResponse?.response as { output?: unknown } | undefined
  )?.output;
  if (typeof output === 'string') {
    const trimmed = output.trim();
    if (
      trimmed === MICROCOMPACT_CLEARED_MESSAGE ||
      isPrunedToolResultPlaceholder(trimmed) ||
      isClearedMediaPlaceholder(trimmed)
    ) {
      return true;
    }
  }
  const nested = (part.functionResponse as { parts?: unknown } | undefined)
    ?.parts;
  if (Array.isArray(nested)) {
    for (const inner of nested as Part[]) {
      if (typeof inner.text === 'string') {
        const trimmed = inner.text.trim();
        if (
          trimmed === MICROCOMPACT_CLEARED_MESSAGE ||
          isPrunedToolResultPlaceholder(trimmed) ||
          isClearedMediaPlaceholder(trimmed)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function consumeBilledSkillBody(
  part: Part,
  billedSkillBodies: Set<string>,
): boolean {
  if (billedSkillBodies.size === 0) return false;
  const output = (
    part.functionResponse?.response as { output?: unknown } | undefined
  )?.output;
  if (typeof output !== 'string') return false;
  if (billedSkillBodies.delete(output)) return true;
  for (const body of billedSkillBodies) {
    if (output.startsWith(`${body}\n`)) {
      billedSkillBodies.delete(body);
      return true;
    }
  }
  return false;
}

interface TurnAccumulator {
  turnNumber: number;
  promptId?: string;
  userTokens: number;
  assistantTokens: number;
  toolCallTokens: number;
  toolResultTokens: number;
  mediaTokens: number;
  hiddenThoughtPartCount: number;
  toolCallCount: number;
  toolNames: string[];
  mediaCount: number;
  hasCompactedContent: boolean;
  userTextParts: string[];
  assistantTextParts: string[];
}

function createTurnAccumulator(
  turnNumber: number,
  promptId?: string,
): TurnAccumulator {
  return {
    turnNumber,
    ...(promptId ? { promptId } : {}),
    userTokens: 0,
    assistantTokens: 0,
    toolCallTokens: 0,
    toolResultTokens: 0,
    mediaTokens: 0,
    hiddenThoughtPartCount: 0,
    toolCallCount: 0,
    toolNames: [],
    mediaCount: 0,
    hasCompactedContent: false,
    userTextParts: [],
    assistantTextParts: [],
  };
}

function isInternalInjectedUserPart(part: Part): boolean {
  if (isAutoMemoryRecallPart(part)) return true;
  if (typeof part.partMetadata?.[PERMISSION_CONTEXT_METADATA] === 'string') {
    return true;
  }
  if (part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true) return true;
  if (typeof part.partMetadata?.[DATE_REMINDER_METADATA] === 'string') {
    return true;
  }
  return false;
}

function isPureSyntheticUserReminder(content: Content): boolean {
  if (content.role !== 'user') return false;
  if (getApiHistoryPromptId(content) !== undefined) return false;
  const parts = content.parts ?? [];
  if (parts.length === 0) return true;
  if (isSystemReminderContent(content)) return true;
  return parts.every((part) => {
    if (isInternalInjectedUserPart(part)) return true;
    if (typeof part.text !== 'string') return false;
    return stripInternalEnvelopeBlocks(part.text).length === 0;
  });
}

function buildTurnsSection(
  config: Config,
  activeHistoryAvailable: boolean,
  conversationEntries: readonly Content[],
  imageTokenEstimate: number,
  redactionStats: ServeSessionContextComposition['redactionStats'],
): ServeSessionContextComposition['turns'] {
  if (!activeHistoryAvailable) {
    return {
      estimatedTokens: 0,
      accuracy: 'unavailable',
      totalTurns: 0,
      truncated: false,
      omittedEarlierTurns: 0,
      items: [],
    };
  }

  const skillTool = config.getToolRegistry?.()?.getTool(ToolNames.SKILL);
  const loadedContentNames: ReadonlyMap<string, string> =
    skillTool && 'getLoadedSkillContentNames' in skillTool
      ? (
          skillTool as {
            getLoadedSkillContentNames(): ReadonlyMap<string, string>;
          }
        ).getLoadedSkillContentNames()
      : new Map();
  const remainingSkillBodies = new Set(loadedContentNames.keys());

  const accumulators: TurnAccumulator[] = [];
  let current: TurnAccumulator | undefined;

  for (const content of conversationEntries) {
    const promptId = getApiHistoryPromptId(content);
    const startsNewUserTurn =
      content.role === 'user' &&
      !isToolResponseOnlyContent(content) &&
      !isPureSyntheticUserReminder(content);

    if (startsNewUserTurn) {
      current = createTurnAccumulator(accumulators.length + 1, promptId);
      accumulators.push(current);
    } else if (!current) {
      // Leading continuation/model/synthetic entry after compression or recovery.
      current = createTurnAccumulator(accumulators.length + 1, promptId);
      accumulators.push(current);
    }

    for (const part of content.parts ?? []) {
      if (isPartMicrocompacted(part)) {
        current.hasCompactedContent = true;
      }

      if (typeof part.text === 'string') {
        if (isSkillListingReminder(part.text)) continue;

        const partTokens = estimateContextTextTokens(part.text);
        if (content.role === 'model') {
          current.assistantTokens += partTokens;
          if ((part as { thought?: boolean }).thought === true) {
            current.hiddenThoughtPartCount += 1;
            redactionStats.hiddenThoughtsOmitted += 1;
          } else {
            const cleaned = stripInternalEnvelopeBlocks(part.text);
            if (cleaned) current.assistantTextParts.push(cleaned);
          }
        } else {
          current.userTokens += partTokens;
          if (isInternalInjectedUserPart(part)) {
            redactionStats.internalLayersWithheld += 1;
          } else {
            const cleaned = stripInternalEnvelopeBlocks(part.text);
            if (cleaned) current.userTextParts.push(cleaned);
          }
        }
        continue;
      }

      if (part.inlineData || part.fileData) {
        current.mediaTokens += imageTokenEstimate;
        current.mediaCount += 1;
        continue;
      }

      if (part.functionCall) {
        current.toolCallTokens += estimateContextTextTokens(
          JSON.stringify(part.functionCall),
        );
        current.toolCallCount += 1;
        const name = part.functionCall.name;
        if (
          name &&
          !current.toolNames.includes(name) &&
          current.toolNames.length < MAX_TOOL_NAMES_PER_TURN
        ) {
          current.toolNames.push(name);
        }
        continue;
      }

      if (part.functionResponse) {
        if (
          part.functionResponse.name === ToolNames.SKILL &&
          consumeBilledSkillBody(part, remainingSkillBodies)
        ) {
          continue;
        }
        const response = part.functionResponse;
        current.toolResultTokens += estimateContextTextTokens(
          JSON.stringify({
            id: response.id,
            name: response.name,
            response: response.response,
          }),
        );
        const nested = (response as { parts?: unknown }).parts;
        if (Array.isArray(nested)) {
          for (const inner of nested as Part[]) {
            if (inner.inlineData || inner.fileData) {
              current.mediaTokens += imageTokenEstimate;
              current.mediaCount += 1;
            } else if (typeof inner.text === 'string') {
              current.toolResultTokens += estimateContextTextTokens(inner.text);
            }
          }
        }
      }
    }
  }

  let totalEstimatedTokens = 0;
  for (const acc of accumulators) {
    totalEstimatedTokens +=
      acc.userTokens +
      acc.assistantTokens +
      acc.toolCallTokens +
      acc.toolResultTokens +
      acc.mediaTokens;
  }

  const totalTurns = accumulators.length;
  const omittedEarlierTurns = Math.max(0, totalTurns - MAX_TURNS);
  const kept =
    omittedEarlierTurns > 0
      ? accumulators.slice(omittedEarlierTurns)
      : accumulators;

  const items: ServeContextCompositionTurnItem[] = kept.map((acc) => {
    const estimatedTokens =
      acc.userTokens +
      acc.assistantTokens +
      acc.toolCallTokens +
      acc.toolResultTokens +
      acc.mediaTokens;

    let userPreview: string | undefined;
    let userPreviewTruncated = false;
    if (acc.userTextParts.length > 0) {
      const redacted = redactCompositionSecrets(acc.userTextParts.join('\n\n'));
      redactionStats.secretsRedactedCount += redacted.redactedCount;
      const bounded = truncateText(redacted.text, MAX_TURN_PREVIEW_CHARS);
      userPreview = bounded.text;
      userPreviewTruncated = bounded.truncated;
    }

    let assistantPreview: string | undefined;
    let assistantPreviewTruncated = false;
    if (acc.assistantTextParts.length > 0) {
      const redacted = redactCompositionSecrets(
        acc.assistantTextParts.join('\n\n'),
      );
      redactionStats.secretsRedactedCount += redacted.redactedCount;
      const bounded = truncateText(redacted.text, MAX_TURN_PREVIEW_CHARS);
      assistantPreview = bounded.text;
      assistantPreviewTruncated = bounded.truncated;
    }

    return {
      turnNumber: acc.turnNumber,
      ...(acc.promptId ? { promptId: acc.promptId } : {}),
      estimatedTokens,
      breakdown: {
        userTokens: acc.userTokens,
        assistantTokens: acc.assistantTokens,
        toolCallTokens: acc.toolCallTokens,
        toolResultTokens: acc.toolResultTokens,
        mediaTokens: acc.mediaTokens,
      },
      accuracy: acc.hasCompactedContent ? 'compressed' : 'estimated',
      hiddenThoughtPartCount: acc.hiddenThoughtPartCount,
      toolCallCount: acc.toolCallCount,
      toolNames: acc.toolNames,
      mediaCount: acc.mediaCount,
      hasCompactedContent: acc.hasCompactedContent,
      visibility:
        userPreview || assistantPreview ? 'user_visible' : 'metadata_only',
      ...(userPreview !== undefined ? { userPreview } : {}),
      ...(userPreviewTruncated ? { userPreviewTruncated: true } : {}),
      ...(assistantPreview !== undefined ? { assistantPreview } : {}),
      ...(assistantPreviewTruncated ? { assistantPreviewTruncated: true } : {}),
    };
  });

  return {
    estimatedTokens: totalEstimatedTokens,
    accuracy: 'estimated',
    totalTurns,
    truncated: omittedEarlierTurns > 0,
    omittedEarlierTurns,
    items,
  };
}

export async function collectContextComposition(
  config: Config,
): Promise<ServeSessionContextComposition> {
  const modelName = config.getModel?.() || 'unknown';
  const contentGeneratorConfig = config.getContentGeneratorConfig?.();
  const contextWindowKnown =
    typeof contentGeneratorConfig?.contextWindowSize === 'number' &&
    contentGeneratorConfig.contextWindowSize > 0;
  const contextWindowSize = contextWindowKnown
    ? contentGeneratorConfig.contextWindowSize!
    : DEFAULT_TOKEN_LIMIT;

  const llmClient = config.getLlmClient?.();
  const activeChat = llmClient?.isInitialized?.()
    ? llmClient.getChat()
    : undefined;
  const activeHistoryAvailable = Boolean(activeChat);

  // Strictly read per-session last prompt token count from activeChat — NEVER
  // fall back to process-global uiTelemetryService (which can reflect another
  // session in a shared-process serve daemon).
  const rawLastPromptTokens = activeChat?.getLastPromptTokenCount?.();
  const lastReportedContextTokens =
    typeof rawLastPromptTokens === 'number' &&
    Number.isFinite(rawLastPromptTokens) &&
    rawLastPromptTokens > 0
      ? rawLastPromptTokens
      : undefined;

  const history =
    activeChat?.getHistoryShallow?.() ?? activeChat?.getHistory?.() ?? [];
  const preludeLength = getStartupContextLength(history);
  const totalPrefixLength = getStartupContextLength(history, {
    includeCompressed: true,
  });

  const imageTokenEstimate = resolveSlimmingConfig(
    config.getChatCompression?.(),
  ).imageTokenEstimate;

  const redactionStats: ServeSessionContextComposition['redactionStats'] = {
    internalLayersWithheld: 0,
    hiddenThoughtsOmitted: 0,
    secretsRedactedCount: 0,
  };

  const systemPrompt = buildSystemPromptSection(config, redactionStats);
  const preludeEntries = withoutAutoMemorySnapshots(
    history.slice(0, preludeLength),
  );
  const startupContext = buildStartupContextSection(
    config,
    activeHistoryAvailable,
    preludeEntries,
    redactionStats,
  );
  const compression = await buildCompressionSection(
    config,
    activeHistoryAvailable,
    history,
    preludeLength,
    totalPrefixLength,
    imageTokenEstimate,
    redactionStats,
  );
  const conversationEntries = withoutAutoMemorySnapshots(
    history.slice(totalPrefixLength),
  );
  const turns = buildTurnsSection(
    config,
    activeHistoryAvailable,
    conversationEntries,
    imageTokenEstimate,
    redactionStats,
  );

  const overallAccuracy: ServeSessionContextComposition['overallAccuracy'] =
    !activeHistoryAvailable
      ? 'unavailable'
      : lastReportedContextTokens !== undefined
        ? 'actual'
        : compression.isCompressed
          ? 'compressed'
          : 'estimated';

  return {
    modelName,
    contextWindowSize,
    contextWindowKnown,
    ...(lastReportedContextTokens !== undefined
      ? { lastReportedContextTokens }
      : {}),
    activeHistoryAvailable,
    overallAccuracy,
    isCompressed: compression.isCompressed,
    redactionStats,
    systemPrompt,
    startupContext,
    compression,
    turns,
  };
}

export async function buildSessionContextCompositionStatus(
  sessionId: string,
  config: Config,
): Promise<ServeSessionContextCompositionStatus> {
  const composition = await collectContextComposition(config);
  return {
    v: STATUS_SCHEMA_VERSION,
    sessionId,
    collectedAt: new Date().toISOString(),
    composition,
  };
}
