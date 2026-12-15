/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import type {
  Content,
  ContentListUnion,
  ContentUnion,
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
  Part,
  PartUnion,
  ToolListUnion,
} from '@google/genai';
import { AuthType } from './contentGenerator.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  DATE_REMINDER_METADATA,
  RETAINED_COMPACTION_TAIL_REMINDER,
  getStartupContextLength,
  isSystemReminderContent,
  isWrappedSystemReminderPart,
} from './environmentContext.js';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';
import { REATTACH_BOUNDARY_METADATA } from '../services/image-payload-references.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import { estimateTextTokens } from '../utils/request-tokenizer/textTokenizer.js';
import { redactProxyCredentials } from '../utils/runtimeFetchOptions.js';
import { isUserPromptSubmitContextPartText } from '../utils/transcript-records.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import type { CompactionTriggerReason } from './turn.js';

export const REQUEST_INSPECTOR_LIMITS = {
  maxRequests: 12,
  maxEntriesPerRequest: 80,
  maxPreviewChars: 240,
  maxToolNames: 20,
  maxToolArgKeys: 8,
  maxSessionBytes: 256 * 1024,
  maxCompressionEvents: 8,
} as const;

export type SafeRequestProtocol =
  | 'openai'
  | 'openai_responses'
  | 'anthropic'
  | 'gemini'
  | 'unknown';

export type SafeModelRequestOutcome =
  | 'in_flight'
  | 'success'
  | 'error'
  | 'cancelled';

export type SafeRequestEntryKind =
  | 'system_instruction'
  | 'tool_declarations'
  | 'system_context'
  | 'compaction_summary'
  | 'compaction_bridge'
  | 'user_message'
  | 'assistant_message'
  | 'hidden_reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'media_attachment'
  | 'other_omitted';

export type SafeRequestEntryRole = 'system' | 'user' | 'assistant' | 'tool';

export type SafeRequestEntryVisibility =
  | 'safe_excerpt'
  | 'metadata_only'
  | 'omitted';

export type SafeRequestOmittedReason =
  | 'internal_instruction'
  | 'hidden_reasoning'
  | 'raw_tool_payload'
  | 'binary_media'
  | 'unclassified_part';

export interface SafeRequestEntry {
  readonly order: number;
  readonly kind: SafeRequestEntryKind;
  readonly role: SafeRequestEntryRole;
  readonly visibility: SafeRequestEntryVisibility;
  readonly omittedReason?: SafeRequestOmittedReason;
  readonly estimatedTokens: number;
  readonly fingerprint: string;
  readonly excerpt?: string;
  readonly charCount?: number;
  readonly truncated?: boolean;
  readonly redacted?: boolean;
  readonly toolName?: string;
  readonly toolCount?: number;
  readonly toolNames?: readonly string[];
  readonly argKeys?: readonly string[];
  readonly toolOutcome?: 'ok' | 'error' | 'unknown';
  readonly mimeType?: string;
}

export interface SafeReportedRequestUsage {
  readonly promptTokens?: number;
  readonly cachedTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtsTokens?: number;
}

export interface SafeModelRequestSnapshot {
  readonly seq: number;
  readonly timestamp: number;
  readonly promptId: string;
  readonly model: string;
  readonly protocol: SafeRequestProtocol;
  readonly outcome: SafeModelRequestOutcome;
  readonly reportedUsage?: SafeReportedRequestUsage;
  readonly estimatedTotalTokens: number;
  readonly totalEntryCount: number;
  readonly omittedEntryCount: number;
  readonly redactedEntryCount: number;
  readonly entriesTruncated: boolean;
  readonly entries: readonly SafeRequestEntry[];
}

export type CompressionEvidenceStatus =
  | 'ready'
  | 'awaiting_after_request'
  | 'missing_before_request'
  | 'before_evicted'
  | 'after_evicted';

export interface SafeCompressionEvidenceRecord {
  readonly id: number;
  readonly timestamp: number;
  readonly triggerReason?: CompactionTriggerReason;
  readonly originalTokenCount: number;
  readonly newTokenCount: number;
  readonly originalTokenCountIsEstimated?: boolean;
  readonly newTokenCountIsEstimated?: boolean;
  readonly beforeRequestSeq: number | null;
  readonly afterRequestSeq: number | null;
  readonly evidenceStatus: CompressionEvidenceStatus;
}

export interface SafeContextRequestsSnapshot {
  readonly v: 1;
  readonly sessionId: string;
  readonly available: true;
  readonly enabled: boolean;
  readonly enabledAt?: number;
  readonly captureBoundary: 'pre_provider_adapter';
  readonly limits: {
    readonly maxRequests: number;
    readonly maxEntriesPerRequest: number;
    readonly maxPreviewChars: number;
    readonly maxSessionBytes: number;
  };
  readonly truncated: boolean;
  readonly estimatedMemoryBytes: number;
  readonly requests: readonly SafeModelRequestSnapshot[];
  readonly compressions: readonly SafeCompressionEvidenceRecord[];
}

export interface CapturedRequestHandle {
  finish(
    outcome: Exclude<SafeModelRequestOutcome, 'in_flight'>,
    usage?: GenerateContentResponseUsageMetadata,
  ): void;
}

export interface CompressionEvidenceInput {
  readonly triggerReason?: CompactionTriggerReason;
  readonly originalTokenCount: number;
  readonly newTokenCount: number;
  readonly originalTokenCountIsEstimated?: boolean;
  readonly newTokenCountIsEstimated?: boolean;
}

interface StoredRequest {
  snapshot: SafeModelRequestSnapshot;
  bytes: number;
}

interface StoredCompression {
  readonly id: number;
  readonly timestamp: number;
  readonly triggerReason?: CompactionTriggerReason;
  readonly originalTokenCount: number;
  readonly newTokenCount: number;
  readonly originalTokenCountIsEstimated?: boolean;
  readonly newTokenCountIsEstimated?: boolean;
  readonly beforeRequestSeq: number | null;
  afterRequestSeq: number | null;
}

const REDACTED = '<redacted>';
const SAFE_TOOL_NAME_RE = /^[A-Za-z0-9_.:/@-]{1,80}$/;
const SAFE_ARG_KEY_RE = /^[A-Za-z0-9_.-]{1,48}$/;
const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,31}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;

const INTERNAL_ENVELOPE_TAGS = [
  'system-reminder',
  'task-notification',
  'qwen:session-start-context',
  'qwen:user-prompt-submit-context',
  'plan-mode-active',
  'background-tasks',
  'available_skills',
  'compaction-transcript-hint',
  'state_snapshot',
  'analysis',
] as const;

const REASONING_ENVELOPE_TAGS = ['think', 'thought'] as const;

const SECRET_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly replacement: string;
}> = [
  {
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
    replacement: REDACTED,
  },
  {
    pattern: /(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(Basic\s+)[A-Za-z0-9+/=]{8,}/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(QQBot\s+)[A-Za-z0-9._~+/=-]{6,}/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(Authorization\s*:\s*)\S+(?:\s+\S+)?/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /(x-api-key\s*:\s*|x-acs-dingtalk-access-token\s*:\s*)\S+/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g,
    replacement: `sk-${REDACTED}`,
  },
  {
    pattern:
      /\b(?:ghp_|gho_|ghs_|ghu_|github_pat_|glpat-|xox[bpoa]-)[A-Za-z0-9_-]{16,}\b/g,
    replacement: REDACTED,
  },
  {
    pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
    replacement: REDACTED,
  },
  {
    pattern:
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|secret[_-]?key|token|secret|password|passwd|pwd)\s*[=:]\s*)(["'])[^"'\r\n]{4,}\2/gi,
    replacement: `$1$2${REDACTED}$2`,
  },
  {
    pattern:
      /([A-Z][A-Z0-9]{0,40}(?:_[A-Z0-9]{1,40}){0,8}_(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*)(["'])[^"'\r\n]{4,}\2/g,
    replacement: `$1$2${REDACTED}$2`,
  },
  {
    pattern:
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|app[_-]?secret|secret[_-]?key|token|secret|password|passwd|pwd)\s*[=:]\s*["']?)[^\s"',;]{6,}/gi,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern:
      /([A-Z][A-Z0-9]{0,40}(?:_[A-Z0-9]{1,40}){0,8}_(?:KEY|TOKEN|SECRET|PASSWORD)\s*[=:]\s*["']?)[^\s"',;]{6,}/g,
    replacement: `$1${REDACTED}`,
  },
  {
    pattern:
      /("(?:api_key|api-key|apikey|token|secret|password|pwd|access_token|refresh_token|client_secret|app_secret|authorization)"\s*:\s*")[^"]{6,}(")/gi,
    replacement: `$1${REDACTED}$2`,
  },
];

// Scheme URL with userinfo, including whitespace/newlines inside userinfo before `@`.
const SCHEME_URL_USERINFO_RE =
  /\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^/?#]{1,200}?)@([^\s/?#]+)/gi;

const inspectors = new WeakMap<object, SessionRequestInspector>();
const requestInspectorSuppressionContext = new AsyncLocalStorage<boolean>();

export function runWithRequestInspectorSuppressed<T>(fn: () => T): T {
  return requestInspectorSuppressionContext.run(true, fn);
}

export function isRequestInspectorSuppressed(): boolean {
  return requestInspectorSuppressionContext.getStore() === true;
}

export function requestInspector(
  config: { getSessionId(): string } | undefined,
  sessionId?: string,
): SessionRequestInspector | undefined {
  if (!config || isChatRecordingSuppressed()) return undefined;
  const inspector = inspectors.get(config);
  if (!inspector || inspector.isDisposed()) return undefined;
  const expected = sessionId ?? config.getSessionId();
  return inspector.sessionId === expected ? inspector : undefined;
}

export function resolveRequestProtocol(
  authType?: AuthType | string,
): SafeRequestProtocol {
  switch (authType) {
    case AuthType.USE_OPENAI:
    case AuthType.QWEN_OAUTH:
    case AuthType.QWEN_SUBSCRIPTION:
      return 'openai';
    case AuthType.USE_OPENAI_RESPONSES:
      return 'openai_responses';
    case AuthType.USE_ANTHROPIC:
      return 'anthropic';
    case AuthType.USE_GEMINI:
    case AuthType.USE_VERTEX_AI:
      return 'gemini';
    default:
      return 'unknown';
  }
}

function safeNonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function isDisallowedControlOrBidi(code: number): boolean {
  return (
    (code >= 0x00 && code <= 0x08) ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function sanitizeControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!isDisallowedControlOrBidi(code)) {
      out += text[i];
    }
  }
  return out;
}

function redactUrlUserinfo(text: string): string {
  let out = text.replace(
    SCHEME_URL_USERINFO_RE,
    (match, scheme: string, userinfo: string, host: string) => {
      // Avoid matching across separate sentences that merely contain an email
      // address later on the same line: validate via WHATWG URL parsing when
      // newlines are present or require a compact username before `:`.
      const colonIdx = userinfo.indexOf(':');
      if (colonIdx !== -1) {
        const userPart = userinfo.slice(0, colonIdx);
        if (
          userPart.length > 64 ||
          /[,;()]/.test(userPart) ||
          (/[\s]/.test(userPart) && userPart.includes('.'))
        ) {
          return match;
        }
        if (/[\r\n]/.test(userinfo)) {
          try {
            const parsed = new URL(
              `${scheme}${userinfo.replace(/[\r\n\t]+/g, '')}@${host}`,
            );
            if (!parsed.username && !parsed.password) return match;
          } catch {
            return match;
          }
        }
        return `${scheme}${REDACTED}@${host}`;
      }
      if (/[\s,;()]/.test(userinfo) || userinfo.length > 64) {
        return match;
      }
      return `${scheme}${REDACTED}@${host}`;
    },
  );
  out = redactProxyCredentials(out);
  return out;
}

export function redactSafePreviewText(
  raw: string,
  runtimeSecrets: ReadonlyArray<string | undefined> = [],
): { text: string; redacted: boolean } {
  let text = sanitizeControlChars(raw);
  const before = text;

  for (const secret of runtimeSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      text = text.split(secret).join(REDACTED);
    }
  }

  text = redactUrlUserinfo(text);
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    text = text.replace(pattern, replacement);
  }

  return { text, redacted: text !== before };
}

function stripTaggedEnvelopes(
  text: string,
  tags: readonly string[],
): {
  visibleText: string;
  strippedInternal: boolean;
  strippedMaterial: string;
} {
  let current = text;
  let strippedInternal = false;
  const strippedParts: string[] = [];

  for (const tag of tags) {
    const openPrefix = `<${tag}`;
    const closeTag = `</${tag}>`;
    let guard = 0;
    while (guard < 64) {
      guard += 1;
      const openIdx = current.indexOf(openPrefix);
      if (openIdx === -1) break;
      const afterName = current[openIdx + openPrefix.length];
      if (
        afterName !== '>' &&
        afterName !== ' ' &&
        afterName !== '\t' &&
        afterName !== '\n' &&
        afterName !== '\r'
      ) {
        break;
      }
      const openEnd = current.indexOf('>', openIdx + openPrefix.length);
      if (openEnd === -1) {
        // Unclosed opening tag: fail-closed from the tag onward.
        strippedParts.push(current.slice(openIdx));
        current = current.slice(0, openIdx);
        strippedInternal = true;
        break;
      }
      const closeIdx = current.indexOf(closeTag, openEnd + 1);
      if (closeIdx === -1) {
        // Unclosed internal envelope: fail-closed to end of part.
        strippedParts.push(current.slice(openIdx));
        current = current.slice(0, openIdx);
        strippedInternal = true;
        break;
      }
      strippedParts.push(current.slice(openIdx, closeIdx + closeTag.length));
      current =
        current.slice(0, openIdx) + current.slice(closeIdx + closeTag.length);
      strippedInternal = true;
    }
  }

  return {
    visibleText: current.trim(),
    strippedInternal,
    strippedMaterial: strippedParts.join('\n'),
  };
}

function stripInternalEnvelopes(text: string) {
  return stripTaggedEnvelopes(text, INTERNAL_ENVELOPE_TAGS);
}

function stripReasoningEnvelopes(text: string) {
  return stripTaggedEnvelopes(text, REASONING_ENVELOPE_TAGS);
}

function isInternalPart(part: Part): boolean {
  if (
    part.partMetadata?.[DATE_REMINDER_METADATA] !== undefined ||
    part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] === true ||
    part.partMetadata?.[REATTACH_BOUNDARY_METADATA] === true ||
    isWrappedSystemReminderPart(part)
  ) {
    return true;
  }
  if (typeof part.text === 'string') {
    const trimmed = part.text.trim();
    if (
      trimmed === RETAINED_COMPACTION_TAIL_REMINDER ||
      isUserPromptSubmitContextPartText(part.text) ||
      isAsyncHookContextPartText(part.text) ||
      trimmed.startsWith('## Relevant memory\n') ||
      trimmed === '## Relevant memory'
    ) {
      return true;
    }
    for (const tag of INTERNAL_ENVELOPE_TAGS) {
      if (
        (trimmed.startsWith(`<${tag}>`) || trimmed.startsWith(`<${tag} `)) &&
        trimmed.endsWith(`</${tag}>`)
      ) {
        return true;
      }
    }
  }
  return false;
}

const COMPACTION_ACK_TEXTS = new Set([
  'Got it. Thanks for the additional context!',
  'Got it. Thanks for the additional context.',
  'Got it. Thanks for the context!',
]);

function classifyCompactionPart(
  role: 'user' | 'assistant',
  text: string,
): {
  kind: 'compaction_summary' | 'compaction_bridge';
  visibility: 'metadata_only' | 'omitted';
  omittedReason: SafeRequestOmittedReason;
} | null {
  const trimmed = text.trim();
  if (role === 'assistant') {
    if (COMPACTION_ACK_TEXTS.has(trimmed)) {
      return {
        kind: 'compaction_bridge',
        visibility: 'omitted',
        omittedReason: 'internal_instruction',
      };
    }
    return null;
  }
  if (
    trimmed.startsWith(
      'Recently accessed file (full current content embedded):',
    )
  ) {
    return {
      kind: 'compaction_bridge',
      visibility: 'omitted',
      omittedReason: 'raw_tool_payload',
    };
  }
  if (
    trimmed.startsWith(
      'The following files were recently accessed before context was compacted.',
    )
  ) {
    return {
      kind: 'compaction_bridge',
      visibility: 'omitted',
      omittedReason: 'internal_instruction',
    };
  }
  if (
    trimmed.startsWith(
      'Recent visual snapshots preserved from before context was compacted',
    )
  ) {
    return {
      kind: 'compaction_bridge',
      visibility: 'omitted',
      omittedReason: 'binary_media',
    };
  }
  if (
    trimmed.includes('<compaction-transcript-hint>') ||
    trimmed.includes('<state_snapshot>') ||
    trimmed.startsWith('Resume the prior task')
  ) {
    return {
      kind: 'compaction_summary',
      visibility: 'metadata_only',
      omittedReason: 'internal_instruction',
    };
  }
  return null;
}

function sanitizeToolName(name: unknown): string {
  if (typeof name !== 'string') return 'tool';
  const cleaned = sanitizeControlChars(name).trim();
  return SAFE_TOOL_NAME_RE.test(cleaned) ? cleaned : 'tool';
}

function sanitizeArgKeys(args: unknown): string[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const keys: string[] = [];
  for (const key of Object.keys(args as Record<string, unknown>)) {
    const cleaned = sanitizeControlChars(key).trim();
    if (SAFE_ARG_KEY_RE.test(cleaned)) {
      keys.push(cleaned);
    }
    if (keys.length >= REQUEST_INSPECTOR_LIMITS.maxToolArgKeys) break;
  }
  return keys;
}

function classifyToolOutcome(response: unknown): 'ok' | 'error' | 'unknown' {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    return 'unknown';
  }
  const record = response as Record<string, unknown>;
  if (record['error'] !== undefined && record['error'] !== null) {
    return 'error';
  }
  if (record['isError'] === true || record['ok'] === false) {
    return 'error';
  }
  if (
    record['output'] !== undefined ||
    record['result'] !== undefined ||
    record['ok'] === true
  ) {
    return 'ok';
  }
  return 'unknown';
}

function sanitizeMimeType(mimeType: unknown): string {
  if (typeof mimeType !== 'string') return 'application/octet-stream';
  const cleaned = sanitizeControlChars(mimeType).trim();
  return SAFE_MIME_RE.test(cleaned) ? cleaned : 'application/octet-stream';
}

function extractTextFromContentUnion(input: ContentUnion | undefined): string {
  if (!input) return '';
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) {
    return input.map((p) => extractTextFromPartUnion(p)).join('\n');
  }
  if ('parts' in input && Array.isArray(input.parts)) {
    return input.parts.map((p) => extractTextFromPartUnion(p)).join('\n');
  }
  return extractTextFromPartUnion(input as PartUnion);
}

function extractTextFromPartUnion(part: PartUnion | undefined): string {
  if (!part) return '';
  if (typeof part === 'string') return part;
  if ('text' in part && typeof part.text === 'string') return part.text;
  return '';
}

function normalizeContents(contents: ContentListUnion | undefined): Content[] {
  if (!contents) return [];
  if (typeof contents === 'string') {
    return [{ role: 'user', parts: [{ text: contents }] }];
  }
  if (Array.isArray(contents)) {
    const out: Content[] = [];
    for (const item of contents) {
      if (!item) continue;
      if (typeof item === 'string') {
        out.push({ role: 'user', parts: [{ text: item }] });
      } else if (Array.isArray(item)) {
        out.push({
          role: 'user',
          parts: item.map((p) => (typeof p === 'string' ? { text: p } : p)),
        });
      } else if ('parts' in item) {
        out.push(item as Content);
      } else {
        out.push({ role: 'user', parts: [item as Part] });
      }
    }
    return out;
  }
  if ('parts' in contents) {
    return [contents as Content];
  }
  return [{ role: 'user', parts: [contents as Part] }];
}

function extractToolDeclarationsMetadata(tools: ToolListUnion | undefined): {
  toolCount: number;
  toolNames: string[];
  fingerprintPayload: string;
  estimatedTokens: number;
} | null {
  if (!tools || !Array.isArray(tools) || tools.length === 0) return null;
  const allNames: string[] = [];
  let estimatedChars = 0;
  for (const tool of tools) {
    if (
      !tool ||
      typeof tool !== 'object' ||
      !('functionDeclarations' in tool)
    ) {
      continue;
    }
    const declarations = (
      tool as { functionDeclarations?: ReadonlyArray<{ name?: unknown }> }
    ).functionDeclarations;
    if (!Array.isArray(declarations)) continue;
    for (const fn of declarations) {
      allNames.push(sanitizeToolName(fn?.name));
      try {
        estimatedChars += JSON.stringify(fn).length;
      } catch {
        estimatedChars += 64;
      }
    }
  }
  if (allNames.length === 0) return null;
  return {
    toolCount: allNames.length,
    toolNames: allNames.slice(0, REQUEST_INSPECTOR_LIMITS.maxToolNames),
    fingerprintPayload: `${allNames.join(',')}|${estimatedChars}`,
    estimatedTokens: Math.max(1, Math.ceil(estimatedChars / 4)),
  };
}

function estimateJsonTokens(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return estimateTextTokens(value);
  try {
    return Math.max(1, Math.ceil(JSON.stringify(value).length / 4));
  } catch {
    return 1;
  }
}

function estimateContentTokensSimple(content: Content): number {
  let total = 0;
  for (const part of content.parts ?? []) {
    if (!part) continue;
    if (typeof part.text === 'string') {
      total += estimateTextTokens(part.text);
    } else if ('functionCall' in part && part.functionCall) {
      total += estimateJsonTokens(part.functionCall);
    } else if ('functionResponse' in part && part.functionResponse) {
      total += estimateJsonTokens(part.functionResponse);
    } else if ('inlineData' in part && part.inlineData) {
      const dataLen =
        typeof part.inlineData.data === 'string'
          ? part.inlineData.data.length
          : 0;
      total += Math.max(85, Math.min(4096, Math.ceil(dataLen / 1024)));
    } else {
      total += 8;
    }
  }
  return Math.max(1, total);
}

function truncateExcerpt(
  text: string,
  maxChars = REQUEST_INSPECTOR_LIMITS.maxPreviewChars,
): { excerpt: string; charCount: number; truncated: boolean } {
  const normalized = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) {
    return { excerpt: normalized, charCount: chars.length, truncated: false };
  }
  return {
    excerpt: `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`,
    charCount: chars.length,
    truncated: true,
  };
}

function buildReportedUsage(
  usage: GenerateContentResponseUsageMetadata | undefined,
): SafeReportedRequestUsage | undefined {
  if (!usage) return undefined;
  const promptTokens = safeNonNegativeInt(usage.promptTokenCount);
  const cachedTokens = safeNonNegativeInt(usage.cachedContentTokenCount);
  const outputTokens = safeNonNegativeInt(usage.candidatesTokenCount);
  const thoughtsTokens = safeNonNegativeInt(usage.thoughtsTokenCount);
  if (
    promptTokens === undefined &&
    cachedTokens === undefined &&
    outputTokens === undefined &&
    thoughtsTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(promptTokens !== undefined ? { promptTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtsTokens !== undefined ? { thoughtsTokens } : {}),
  };
}

function measureBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export class SessionRequestInspector {
  private enabled = false;
  private enabledAt: number | undefined;
  private disposed = false;
  private generation = 0;
  private nextSeq = 0;
  private nextCompressionId = 0;
  private truncated = false;
  private totalBytes = 0;
  private salt: Buffer = randomBytes(32);
  private requests: StoredRequest[] = [];
  private compressions: StoredCompression[] = [];

  constructor(
    config: object,
    readonly sessionId: string,
  ) {
    inspectors.set(config, this);
  }

  isEnabled(): boolean {
    return this.enabled && !this.disposed;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  setEnabled(enabled: boolean): SafeContextRequestsSnapshot {
    if (this.disposed) {
      return this.snapshot();
    }
    if (enabled) {
      if (!this.enabled) {
        this.enabled = true;
        this.enabledAt = Date.now();
      }
    } else {
      this.enabled = false;
      this.enabledAt = undefined;
      this.clearBuffers(true);
    }
    return this.snapshot();
  }

  clear(): SafeContextRequestsSnapshot {
    this.clearBuffers(false);
    return this.snapshot();
  }

  dispose(): void {
    this.disposed = true;
    this.enabled = false;
    this.enabledAt = undefined;
    this.clearBuffers(true);
  }

  recordCompression(input: CompressionEvidenceInput): void {
    if (!this.isEnabled()) return;
    const originalTokenCount = safeNonNegativeInt(input.originalTokenCount);
    const newTokenCount = safeNonNegativeInt(input.newTokenCount);
    if (originalTokenCount === undefined || newTokenCount === undefined) {
      return;
    }
    const beforeRequestSeq = this.requests.at(-1)?.snapshot.seq ?? null;
    this.compressions.push({
      id: ++this.nextCompressionId,
      timestamp: Date.now(),
      ...(input.triggerReason ? { triggerReason: input.triggerReason } : {}),
      originalTokenCount,
      newTokenCount,
      ...(input.originalTokenCountIsEstimated !== undefined
        ? {
            originalTokenCountIsEstimated: input.originalTokenCountIsEstimated,
          }
        : {}),
      ...(input.newTokenCountIsEstimated !== undefined
        ? { newTokenCountIsEstimated: input.newTokenCountIsEstimated }
        : {}),
      beforeRequestSeq,
      afterRequestSeq: null,
    });
    if (
      this.compressions.length > REQUEST_INSPECTOR_LIMITS.maxCompressionEvents
    ) {
      this.compressions.shift();
      this.truncated = true;
    }
  }

  beginRequest(input: {
    request: GenerateContentParameters;
    promptId: string;
    authType?: AuthType | string;
    runtimeSecrets?: ReadonlyArray<string | undefined>;
  }): CapturedRequestHandle | undefined {
    if (!this.isEnabled()) return undefined;
    if (
      isInternalPromptId(input.promptId) ||
      isChatRecordingSuppressed() ||
      isRequestInspectorSuppressed() ||
      subagentIdentityContext.getStore() !== undefined ||
      subagentNameContext.getStore() !== undefined
    ) {
      return undefined;
    }

    const seq = ++this.nextSeq;
    const capturedGeneration = this.generation;
    const projected = this.projectRequest(
      seq,
      input.request,
      input.promptId,
      input.authType,
      input.runtimeSecrets ?? [],
    );

    let snapshot = projected;
    let bytes = measureBytes(snapshot);
    if (bytes > REQUEST_INSPECTOR_LIMITS.maxSessionBytes) {
      snapshot = this.stripExcerptsToFit(snapshot);
      bytes = measureBytes(snapshot);
    }

    this.requests.push({ snapshot, bytes });
    this.totalBytes += bytes;

    // Anchor any pending compression records onto this first post-compression request.
    for (const record of this.compressions) {
      if (record.afterRequestSeq === null) {
        record.afterRequestSeq = seq;
      }
    }

    this.enforceLimits();

    let finished = false;
    return {
      finish: (outcome, usage) => {
        if (finished) return;
        finished = true;
        if (
          this.disposed ||
          !this.enabled ||
          this.generation !== capturedGeneration
        ) {
          return;
        }
        const entry = this.requests.find((item) => item.snapshot.seq === seq);
        if (!entry) return;
        const reportedUsage = buildReportedUsage(usage);
        const updated: SafeModelRequestSnapshot = {
          ...entry.snapshot,
          outcome,
          ...(reportedUsage ? { reportedUsage } : {}),
        };
        const nextBytes = measureBytes(updated);
        this.totalBytes = this.totalBytes - entry.bytes + nextBytes;
        entry.snapshot = updated;
        entry.bytes = nextBytes;
        this.enforceLimits();
      },
    };
  }

  snapshot(): SafeContextRequestsSnapshot {
    const liveSeqs = new Set(this.requests.map((item) => item.snapshot.seq));
    const compressions: SafeCompressionEvidenceRecord[] = this.compressions.map(
      (record) => {
        let evidenceStatus: CompressionEvidenceStatus;
        if (record.beforeRequestSeq === null) {
          evidenceStatus = 'missing_before_request';
        } else if (record.afterRequestSeq === null) {
          evidenceStatus = 'awaiting_after_request';
        } else if (!liveSeqs.has(record.beforeRequestSeq)) {
          evidenceStatus = 'before_evicted';
        } else if (!liveSeqs.has(record.afterRequestSeq)) {
          evidenceStatus = 'after_evicted';
        } else {
          evidenceStatus = 'ready';
        }
        return {
          id: record.id,
          timestamp: record.timestamp,
          ...(record.triggerReason
            ? { triggerReason: record.triggerReason }
            : {}),
          originalTokenCount: record.originalTokenCount,
          newTokenCount: record.newTokenCount,
          ...(record.originalTokenCountIsEstimated !== undefined
            ? {
                originalTokenCountIsEstimated:
                  record.originalTokenCountIsEstimated,
              }
            : {}),
          ...(record.newTokenCountIsEstimated !== undefined
            ? { newTokenCountIsEstimated: record.newTokenCountIsEstimated }
            : {}),
          beforeRequestSeq: record.beforeRequestSeq,
          afterRequestSeq: record.afterRequestSeq,
          evidenceStatus,
        };
      },
    );

    return {
      v: 1,
      sessionId: this.sessionId,
      available: true,
      enabled: this.isEnabled(),
      ...(this.enabledAt !== undefined ? { enabledAt: this.enabledAt } : {}),
      captureBoundary: 'pre_provider_adapter',
      limits: {
        maxRequests: REQUEST_INSPECTOR_LIMITS.maxRequests,
        maxEntriesPerRequest: REQUEST_INSPECTOR_LIMITS.maxEntriesPerRequest,
        maxPreviewChars: REQUEST_INSPECTOR_LIMITS.maxPreviewChars,
        maxSessionBytes: REQUEST_INSPECTOR_LIMITS.maxSessionBytes,
      },
      truncated: this.truncated,
      estimatedMemoryBytes: this.totalBytes,
      requests: this.requests.map((item) => ({
        ...item.snapshot,
        entries: item.snapshot.entries.map((entry) => ({
          ...entry,
          ...(entry.toolNames ? { toolNames: [...entry.toolNames] } : {}),
          ...(entry.argKeys ? { argKeys: [...entry.argKeys] } : {}),
        })),
        ...(item.snapshot.reportedUsage
          ? { reportedUsage: { ...item.snapshot.reportedUsage } }
          : {}),
      })),
      compressions,
    };
  }

  private clearBuffers(rotateSalt: boolean): void {
    this.generation += 1;
    this.requests = [];
    this.compressions = [];
    this.totalBytes = 0;
    this.truncated = false;
    if (rotateSalt) {
      this.salt = randomBytes(32);
    }
  }

  private fingerprint(domain: string, material: string): string {
    return createHmac('sha256', this.salt)
      .update(domain)
      .update('\0')
      .update(material)
      .digest('hex')
      .slice(0, 12);
  }

  private enforceLimits(): void {
    while (
      this.requests.length > REQUEST_INSPECTOR_LIMITS.maxRequests ||
      (this.requests.length > 1 &&
        this.totalBytes > REQUEST_INSPECTOR_LIMITS.maxSessionBytes)
    ) {
      const removed = this.requests.shift();
      if (!removed) break;
      this.totalBytes = Math.max(0, this.totalBytes - removed.bytes);
      this.truncated = true;
    }
  }

  private stripExcerptsToFit(
    snapshot: SafeModelRequestSnapshot,
  ): SafeModelRequestSnapshot {
    return {
      ...snapshot,
      entries: snapshot.entries.map((entry) => {
        if (entry.excerpt === undefined) return entry;
        const { excerpt: _dropped, ...rest } = entry;
        return { ...rest, truncated: true };
      }),
    };
  }

  private projectRequest(
    seq: number,
    req: GenerateContentParameters,
    promptId: string,
    authType: AuthType | string | undefined,
    runtimeSecrets: ReadonlyArray<string | undefined>,
  ): SafeModelRequestSnapshot {
    const entries: SafeRequestEntry[] = [];
    let totalEntryCount = 0;
    let omittedEntryCount = 0;
    let redactedEntryCount = 0;
    let estimatedTotalTokens = 0;

    const pushEntry = (
      entryWithoutOrder: Omit<SafeRequestEntry, 'order'>,
    ): void => {
      totalEntryCount += 1;
      estimatedTotalTokens += entryWithoutOrder.estimatedTokens;
      if (entryWithoutOrder.visibility !== 'safe_excerpt') {
        omittedEntryCount += 1;
      }
      if (entryWithoutOrder.redacted) {
        redactedEntryCount += 1;
      }
      if (entries.length < REQUEST_INSPECTOR_LIMITS.maxEntriesPerRequest) {
        entries.push({
          order: totalEntryCount,
          ...entryWithoutOrder,
        });
      }
    };

    // 1. System / developer instruction slot — never expose text.
    const systemText = extractTextFromContentUnion(
      req.config?.systemInstruction,
    );
    if (systemText.trim().length > 0) {
      pushEntry({
        kind: 'system_instruction',
        role: 'system',
        visibility: 'omitted',
        omittedReason: 'internal_instruction',
        estimatedTokens: Math.max(1, estimateTextTokens(systemText)),
        fingerprint: this.fingerprint('system_instruction', systemText),
      });
    }

    // 2. Declared tools slot — metadata only (count + sanitized names).
    const toolsMeta = extractToolDeclarationsMetadata(req.config?.tools);
    if (toolsMeta) {
      pushEntry({
        kind: 'tool_declarations',
        role: 'system',
        visibility: 'metadata_only',
        estimatedTokens: toolsMeta.estimatedTokens,
        toolCount: toolsMeta.toolCount,
        toolNames: toolsMeta.toolNames,
        fingerprint: this.fingerprint(
          'tool_declarations',
          toolsMeta.fingerprintPayload,
        ),
      });
    }

    // 3. Ordered conversation contents.
    const contents = normalizeContents(req.contents);
    const startupPrefix = getStartupContextLength(contents, {
      includeCompressed: false,
    });
    const compressedPrefix = getStartupContextLength(contents, {
      includeCompressed: true,
    });

    for (let index = 0; index < contents.length; index++) {
      const content = contents[index]!;
      const rawContentKey = (() => {
        try {
          return JSON.stringify(content);
        } catch {
          return `${content.role ?? 'unknown'}:${index}`;
        }
      })();

      if (index < startupPrefix) {
        pushEntry({
          kind: 'system_context',
          role: 'system',
          visibility: 'omitted',
          omittedReason: 'internal_instruction',
          estimatedTokens: estimateContentTokensSimple(content),
          fingerprint: this.fingerprint('startup_context', rawContentKey),
        });
        continue;
      }

      if (compressedPrefix > startupPrefix && index < compressedPrefix) {
        const isPrimarySummary = index === startupPrefix;
        pushEntry({
          kind: isPrimarySummary ? 'compaction_summary' : 'compaction_bridge',
          role: content.role === 'model' ? 'assistant' : 'user',
          visibility: isPrimarySummary ? 'metadata_only' : 'omitted',
          omittedReason: 'internal_instruction',
          estimatedTokens: estimateContentTokensSimple(content),
          fingerprint: this.fingerprint(
            isPrimarySummary ? 'compaction_summary' : 'compaction_bridge',
            rawContentKey,
          ),
        });
        continue;
      }

      if (isSystemReminderContent(content)) {
        pushEntry({
          kind: 'system_context',
          role: 'system',
          visibility: 'omitted',
          omittedReason: 'internal_instruction',
          estimatedTokens: estimateContentTokensSimple(content),
          fingerprint: this.fingerprint('system_context', rawContentKey),
        });
        continue;
      }

      const role = content.role === 'model' ? 'assistant' : 'user';
      const parts = content.parts ?? [];

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;

        // A. Hidden reasoning / thought parts — never expose text or signature.
        if ('thought' in part && Boolean(part.thought)) {
          const thoughtMaterial =
            typeof part.text === 'string'
              ? part.text
              : JSON.stringify(part).slice(0, 512);
          pushEntry({
            kind: 'hidden_reasoning',
            role: 'assistant',
            visibility: 'omitted',
            omittedReason: 'hidden_reasoning',
            estimatedTokens: Math.max(
              1,
              typeof part.text === 'string'
                ? estimateTextTokens(part.text)
                : estimateJsonTokens(part),
            ),
            fingerprint: this.fingerprint('hidden_reasoning', thoughtMaterial),
          });
          continue;
        }

        // B. Tool call — metadata only (sanitized name + top-level arg keys).
        if ('functionCall' in part && part.functionCall) {
          const toolName = sanitizeToolName(part.functionCall.name);
          const argKeys = sanitizeArgKeys(part.functionCall.args);
          let rawCallHash = toolName;
          try {
            rawCallHash = JSON.stringify({
              id: part.functionCall.id ?? '',
              name: toolName,
              args: part.functionCall.args ?? {},
            });
          } catch {
            rawCallHash = `${toolName}:${argKeys.join(',')}`;
          }
          pushEntry({
            kind: 'tool_call',
            role: 'assistant',
            visibility: 'metadata_only',
            omittedReason: 'raw_tool_payload',
            toolName,
            argKeys,
            estimatedTokens: Math.max(1, estimateJsonTokens(part.functionCall)),
            fingerprint: this.fingerprint('tool_call', rawCallHash),
          });
          continue;
        }

        // C. Tool response — metadata only (sanitized name + coarse outcome).
        if ('functionResponse' in part && part.functionResponse) {
          const toolName = sanitizeToolName(part.functionResponse.name);
          const toolOutcome = classifyToolOutcome(
            part.functionResponse.response,
          );
          let rawRespHash = toolName;
          try {
            rawRespHash = JSON.stringify({
              id: part.functionResponse.id ?? '',
              name: toolName,
              response: part.functionResponse.response ?? {},
            });
          } catch {
            rawRespHash = `${toolName}:${toolOutcome}`;
          }
          pushEntry({
            kind: 'tool_result',
            role: 'tool',
            visibility: 'metadata_only',
            omittedReason: 'raw_tool_payload',
            toolName,
            toolOutcome,
            estimatedTokens: Math.max(
              1,
              estimateJsonTokens(part.functionResponse),
            ),
            fingerprint: this.fingerprint('tool_result', rawRespHash),
          });
          continue;
        }

        // D. Media attachments — MIME type metadata only.
        if (
          ('inlineData' in part && part.inlineData) ||
          ('fileData' in part && part.fileData)
        ) {
          const inline = 'inlineData' in part ? part.inlineData : undefined;
          const fileData = 'fileData' in part ? part.fileData : undefined;
          const mimeType = sanitizeMimeType(
            inline?.mimeType ?? fileData?.mimeType,
          );
          const dataLen =
            typeof inline?.data === 'string' ? inline.data.length : 0;
          const material = inline
            ? `${mimeType}:inline:${dataLen}:${inline.data?.slice(0, 64) ?? ''}`
            : `${mimeType}:file:${fileData?.fileUri ?? ''}`;
          pushEntry({
            kind: 'media_attachment',
            role,
            visibility: 'metadata_only',
            omittedReason: 'binary_media',
            mimeType,
            estimatedTokens: Math.max(
              85,
              Math.min(4096, Math.ceil(dataLen / 1024)),
            ),
            fingerprint: this.fingerprint('media_attachment', material),
          });
          continue;
        }

        // E. Standalone thoughtSignature without visible text — omit.
        if (
          'thoughtSignature' in part &&
          Boolean((part as { thoughtSignature?: unknown }).thoughtSignature) &&
          typeof part.text !== 'string'
        ) {
          pushEntry({
            kind: 'hidden_reasoning',
            role: 'assistant',
            visibility: 'omitted',
            omittedReason: 'hidden_reasoning',
            estimatedTokens: 1,
            fingerprint: this.fingerprint(
              'thought_signature',
              String((part as { thoughtSignature?: unknown }).thoughtSignature),
            ),
          });
          continue;
        }

        // F. Internal reminder part inside a mixed Content — omit completely.
        if (isInternalPart(part)) {
          pushEntry({
            kind: 'system_context',
            role: 'system',
            visibility: 'omitted',
            omittedReason: 'internal_instruction',
            estimatedTokens: Math.max(
              1,
              typeof part.text === 'string' ? estimateTextTokens(part.text) : 1,
            ),
            fingerprint: this.fingerprint(
              'system_context_part',
              typeof part.text === 'string' ? part.text : rawContentKey,
            ),
          });
          continue;
        }

        // G. Visible user or assistant text — whitelist safe excerpt + defense-in-depth redaction.
        if (typeof part.text === 'string') {
          const compactionClass = classifyCompactionPart(role, part.text);
          if (compactionClass) {
            pushEntry({
              kind: compactionClass.kind,
              role,
              visibility: compactionClass.visibility,
              omittedReason: compactionClass.omittedReason,
              estimatedTokens: Math.max(1, estimateTextTokens(part.text)),
              fingerprint: this.fingerprint(compactionClass.kind, part.text),
            });
            continue;
          }

          if (role === 'assistant') {
            const { visibleText, strippedInternal, strippedMaterial } =
              stripReasoningEnvelopes(part.text);
            if (strippedInternal) {
              pushEntry({
                kind: 'hidden_reasoning',
                role: 'assistant',
                visibility: 'omitted',
                omittedReason: 'hidden_reasoning',
                estimatedTokens: Math.max(
                  1,
                  estimateTextTokens(strippedMaterial || part.text),
                ),
                fingerprint: this.fingerprint(
                  'hidden_reasoning_tag',
                  strippedMaterial || part.text,
                ),
              });
            }
            if (visibleText.length === 0) continue;
            const { text: redactedText, redacted } = redactSafePreviewText(
              visibleText,
              runtimeSecrets,
            );
            const { excerpt, charCount, truncated } =
              truncateExcerpt(redactedText);
            pushEntry({
              kind: 'assistant_message',
              role: 'assistant',
              visibility: 'safe_excerpt',
              excerpt,
              charCount,
              truncated,
              ...(redacted ? { redacted: true } : {}),
              estimatedTokens: Math.max(1, estimateTextTokens(visibleText)),
              fingerprint: this.fingerprint('assistant_message', visibleText),
            });
            continue;
          }

          const { visibleText, strippedInternal, strippedMaterial } =
            stripInternalEnvelopes(part.text);

          if (strippedInternal && visibleText.length === 0) {
            pushEntry({
              kind: 'system_context',
              role: 'system',
              visibility: 'omitted',
              omittedReason: 'internal_instruction',
              estimatedTokens: Math.max(1, estimateTextTokens(part.text)),
              fingerprint: this.fingerprint(
                'system_context_part',
                strippedMaterial || part.text,
              ),
            });
            continue;
          }

          if (strippedInternal) {
            pushEntry({
              kind: 'system_context',
              role: 'system',
              visibility: 'omitted',
              omittedReason: 'internal_instruction',
              estimatedTokens: Math.max(
                1,
                estimateTextTokens(strippedMaterial || part.text),
              ),
              fingerprint: this.fingerprint(
                'system_context_embedded',
                strippedMaterial || part.text,
              ),
            });
          }

          if (visibleText.length === 0) continue;

          const { text: redactedText, redacted } = redactSafePreviewText(
            visibleText,
            runtimeSecrets,
          );
          const { excerpt, charCount, truncated } =
            truncateExcerpt(redactedText);
          pushEntry({
            kind: 'user_message',
            role: 'user',
            visibility: 'safe_excerpt',
            excerpt,
            charCount,
            truncated,
            ...(redacted ? { redacted: true } : {}),
            estimatedTokens: Math.max(1, estimateTextTokens(visibleText)),
            fingerprint: this.fingerprint('user_message', visibleText),
          });
          continue;
        }

        // H. Fail-closed for any unknown part shape.
        pushEntry({
          kind: 'other_omitted',
          role,
          visibility: 'omitted',
          omittedReason: 'unclassified_part',
          estimatedTokens: Math.max(1, estimateJsonTokens(part)),
          fingerprint: this.fingerprint(
            'other_omitted',
            (() => {
              try {
                return JSON.stringify(part);
              } catch {
                return 'unserializable';
              }
            })(),
          ),
        });
      }
    }

    const safePromptId = sanitizeControlChars(promptId).slice(0, 128);
    const safeModel = sanitizeControlChars(req.model || '').slice(0, 128);

    return {
      seq,
      timestamp: Date.now(),
      promptId: safePromptId,
      model: safeModel,
      protocol: resolveRequestProtocol(authType),
      outcome: 'in_flight',
      estimatedTotalTokens,
      totalEntryCount,
      omittedEntryCount,
      redactedEntryCount,
      entriesTruncated:
        totalEntryCount > REQUEST_INSPECTOR_LIMITS.maxEntriesPerRequest,
      entries,
    };
  }
}
