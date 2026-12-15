/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes } from 'node:crypto';
import type {
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
  Part,
} from '@google/genai';
import { AuthType } from './contentGenerator.js';
import { RETAINED_COMPACTION_TAIL_REMINDER } from './environmentContext.js';
import { isChatRecordingSuppressed } from '../utils/chat-recording-suppression-context.js';
import { isInternalPromptId } from '../utils/internalPromptIds.js';
import {
  subagentIdentityContext,
  subagentNameContext,
} from '../utils/subagentNameContext.js';
import type { CompactionTriggerReason } from './turn.js';

export const REQUEST_INSPECTOR_LIMITS = {
  maxRequests: 12,
  maxEntriesPerRequest: 80,
  maxPreviewChars: 0,
  maxSessionBytes: 256 * 1024,
  maxCompressionEvents: 8,
} as const;

const inspectors = new WeakMap<object, SessionRequestInspector>();
const dispatched = new WeakMap<
  GenerateContentParameters,
  SessionRequestInspector
>();

export function markMainRequest(
  owner: { getSessionId(): string },
  request: GenerateContentParameters,
) {
  const inspector = requestInspector(owner);
  if (inspector?.isEnabled()) dispatched.set(request, inspector);
}

export function consumeMainRequest(request: GenerateContentParameters) {
  const inspector = dispatched.get(request);
  dispatched.delete(request);
  return inspector;
}
const suppressed = new AsyncLocalStorage<boolean>();

export function runWithRequestInspectorSuppressed<T>(fn: () => T): T {
  return suppressed.run(true, fn);
}

function auxiliary() {
  return (
    suppressed.getStore() ||
    isChatRecordingSuppressed() ||
    subagentIdentityContext.getStore() !== undefined ||
    subagentNameContext.getStore() !== undefined
  );
}

export function requestInspector(
  config: { getSessionId(): string } | undefined,
  sessionId?: string,
) {
  if (!config) return undefined;
  const inspector = inspectors.get(config);
  if (!inspector || inspector.isDisposed() || auxiliary()) return undefined;
  return inspector.sessionId === config.getSessionId() &&
    (sessionId === undefined || sessionId === inspector.sessionId)
    ? inspector
    : undefined;
}

function protocolFor(auth?: AuthType | string) {
  switch (auth) {
    case AuthType.USE_OPENAI:
    case AuthType.QWEN_OAUTH:
    case AuthType.QWEN_SUBSCRIPTION:
      return 'openai' as const;
    case AuthType.USE_OPENAI_RESPONSES:
      return 'openai_responses' as const;
    case AuthType.USE_ANTHROPIC:
      return 'anthropic' as const;
    case AuthType.USE_GEMINI:
    case AuthType.USE_VERTEX_AI:
      return 'gemini' as const;
    default:
      return 'unknown' as const;
  }
}

type Kind =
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

interface Entry {
  order: number;
  kind: Kind;
  role: 'user' | 'assistant' | 'system' | 'tool';
  visibility: 'metadata_only';
  estimatedTokens: number;
  fingerprint: string;
  toolCount?: number;
}

interface Snapshot {
  seq: number;
  timestamp: number;
  promptId: string;
  model: string;
  protocol: ReturnType<typeof protocolFor>;
  outcome: 'in_flight' | 'success' | 'error' | 'cancelled';
  reportedUsage?: ReturnType<typeof usageCounts>;
  estimatedTotalTokens: number;
  totalEntryCount: number;
  omittedEntryCount: number;
  redactedEntryCount: number;
  entriesTruncated: boolean;
  entries: Entry[];
}

export interface CapturedRequestHandle {
  finish(
    outcome: Exclude<Snapshot['outcome'], 'in_flight'>,
    usage?: GenerateContentResponseUsageMetadata,
  ): void;
}

interface Compression {
  originalTokenCount: number;
  newTokenCount: number;
  originalTokenCountIsEstimated?: boolean;
  newTokenCountIsEstimated?: boolean;
  triggerReason?: CompactionTriggerReason;
}

interface Evidence extends Compression {
  timestamp: number;
  id: number;
  beforeRequestSeq: number | null;
  afterRequestSeq: number | null;
}

function count(n: number | undefined) {
  return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function usageCounts(usage: GenerateContentResponseUsageMetadata) {
  return {
    promptTokens: count(usage.promptTokenCount),
    cachedTokens: count(usage.cachedContentTokenCount),
    outputTokens: count(usage.candidatesTokenCount),
    thoughtsTokens: count(usage.thoughtsTokenCount),
  };
}

// A role is not proof that a part is public. These labels never authorize text.
function kindFor(part: Part, role?: string): Kind {
  if (role !== 'user' && role !== 'model') return 'other_omitted';
  if (part.thought || part.thoughtSignature) return 'hidden_reasoning';
  if (part.functionCall) return 'tool_call';
  if (part.functionResponse) return 'tool_result';
  if (part.inlineData || part.fileData) return 'media_attachment';
  if (typeof part.text !== 'string') return 'other_omitted';
  if (part.partMetadata) return 'system_context';
  if (part.text === RETAINED_COMPACTION_TAIL_REMINDER)
    return 'compaction_bridge';
  return role === 'model' ? 'assistant_message' : 'user_message';
}

export class SessionRequestInspector {
  private salt?: Buffer;
  private enabledAt?: number;
  private disposed = false;
  private seq = 0;
  private compressionId = 0;
  private truncated = false;
  private requests: Snapshot[] = [];
  private compressions: Evidence[] = [];

  constructor(
    config: object,
    readonly sessionId: string,
  ) {
    inspectors.get(config)?.dispose();
    inspectors.set(config, this);
  }

  isDisposed() {
    return this.disposed;
  }

  isEnabled() {
    return this.salt !== undefined;
  }

  setEnabled(enabled: boolean) {
    if (!enabled) {
      this.enabledAt = undefined;
      this.reset();
    } else if (!this.disposed && !this.salt) {
      this.enabledAt = Date.now();
      this.salt = randomBytes(32);
    }
    return this.snapshot();
  }

  private reset() {
    this.salt?.fill(0);
    this.salt = undefined;
    this.requests = [];
    this.compressions = [];
    this.truncated = false;
  }

  dispose() {
    this.disposed = true;
    this.enabledAt = undefined;
    this.reset();
  }

  clear() {
    const enabled = this.isEnabled();
    this.reset();
    return this.setEnabled(enabled);
  }

  recordCompression(input: Compression) {
    if (!this.salt || auxiliary()) return;
    const originalTokenCount = count(input.originalTokenCount);
    const newTokenCount = count(input.newTokenCount);
    if (originalTokenCount === undefined || newTokenCount === undefined) return;
    const reason = input.triggerReason;
    this.compressions.push({
      id: ++this.compressionId,
      timestamp: Date.now(),
      originalTokenCount,
      newTokenCount,
      originalTokenCountIsEstimated:
        input.originalTokenCountIsEstimated === true,
      newTokenCountIsEstimated: input.newTokenCountIsEstimated === true,
      triggerReason:
        reason === 'manual' ||
        reason === 'token_limit' ||
        reason === 'image_overflow' ||
        reason === 'payload_overflow'
          ? reason
          : undefined,
      beforeRequestSeq: this.requests.at(-1)?.seq ?? null,
      afterRequestSeq: null,
    });
    if (
      this.compressions.length > REQUEST_INSPECTOR_LIMITS.maxCompressionEvents
    ) {
      this.compressions.shift();
      this.truncated = true;
    }
    this.trim();
  }

  private bytes() {
    return Buffer.byteLength(
      JSON.stringify([this.requests, this.compressions]),
    );
  }

  private trim() {
    while (
      this.requests.length &&
      (this.requests.length > REQUEST_INSPECTOR_LIMITS.maxRequests ||
        this.bytes() > REQUEST_INSPECTOR_LIMITS.maxSessionBytes)
    ) {
      this.requests.shift();
      this.truncated = true;
    }
  }

  beginRequest(input: {
    request: GenerateContentParameters;
    promptId: string;
    authType?: AuthType | string;
  }): CapturedRequestHandle | undefined {
    const salt = this.salt;
    if (!salt || auxiliary() || isInternalPromptId(input.promptId))
      return undefined;
    const { config, contents } = input.request;
    const entries: Entry[] = [];
    let totalEntryCount = 0;
    let estimatedTotalTokens = 0;
    const append = (
      kind: Kind,
      role: Entry['role'],
      value: unknown,
      toolCount?: number,
    ) => {
      totalEntryCount++;
      if (entries.length >= REQUEST_INSPECTOR_LIMITS.maxEntriesPerRequest)
        return;
      const material = JSON.stringify(value);
      const estimatedTokens = Math.ceil(material.length / 4);
      estimatedTotalTokens += estimatedTokens;
      entries.push({
        order: totalEntryCount,
        kind,
        role,
        visibility: 'metadata_only',
        estimatedTokens,
        fingerprint: createHmac('sha256', salt)
          .update(kind)
          .update(role)
          .update(material)
          .digest('hex')
          .slice(0, 24),
        ...(toolCount === undefined ? {} : { toolCount }),
      });
    };
    if (config?.systemInstruction)
      append('system_instruction', 'system', config.systemInstruction);
    if (config?.tools?.length) {
      let tools = 0;
      for (const tool of config.tools) {
        if (
          'functionDeclarations' in tool &&
          Array.isArray(tool.functionDeclarations)
        )
          tools += tool.functionDeclarations.length;
      }
      append('tool_declarations', 'system', config.tools, tools);
    }
    for (const content of Array.isArray(contents) ? contents : [contents]) {
      if (
        typeof content !== 'object' ||
        !('parts' in content) ||
        !Array.isArray(content.parts)
      ) {
        append('other_omitted', 'system', content);
        continue;
      }
      for (const part of content.parts) {
        const kind = kindFor(part, content.role);
        const role =
          kind === 'tool_result'
            ? 'tool'
            : content.role === 'model'
              ? 'assistant'
              : content.role === 'user'
                ? 'user'
                : 'system';
        append(kind, role, part);
      }
    }
    const seq = ++this.seq;
    const snapshot: Snapshot = {
      seq,
      timestamp: Date.now(),
      promptId: '',
      model: '',
      protocol: protocolFor(input.authType),
      outcome: 'in_flight',
      estimatedTotalTokens,
      totalEntryCount,
      omittedEntryCount: totalEntryCount,
      redactedEntryCount: 0,
      entriesTruncated: entries.length < totalEntryCount,
      entries,
    };
    this.requests.push(snapshot);
    for (const event of this.compressions) event.afterRequestSeq ??= seq;
    this.trim();
    return {
      finish: (outcome, usage) => {
        const current = this.requests.find((r) => r.seq === seq);
        if (current?.outcome !== 'in_flight') return;
        current.outcome = outcome;
        if (usage) current.reportedUsage = usageCounts(usage);
        this.trim();
      },
    };
  }

  private evidence(event: Evidence) {
    if (event.beforeRequestSeq === null)
      return 'missing_before_request' as const;
    if (!this.requests.some((r) => r.seq === event.beforeRequestSeq))
      return 'before_evicted' as const;
    if (event.afterRequestSeq === null)
      return 'awaiting_after_request' as const;
    return 'ready' as const;
  }

  snapshot() {
    return {
      v: 1 as const,
      sessionId: this.sessionId,
      available: true as const,
      enabled: this.isEnabled(),
      enabledAt: this.enabledAt,
      captureBoundary: 'pre_provider_adapter' as const,
      limits: { ...REQUEST_INSPECTOR_LIMITS },
      truncated: this.truncated,
      estimatedMemoryBytes:
        this.requests.length || this.compressions.length ? this.bytes() : 0,
      requests: structuredClone(this.requests),
      compressions: this.compressions.map((event) => ({
        ...event,
        evidenceStatus: this.evidence(event),
      })),
    };
  }
}
