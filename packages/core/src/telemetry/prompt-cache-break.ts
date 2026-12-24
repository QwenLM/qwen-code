/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createHash } from 'node:crypto';
import type {
  Content,
  GenerateContentConfig,
  GenerateContentResponseUsageMetadata,
  Part,
  Tool,
  ToolUnion,
} from '@google/genai';
import { getGenAiUsageProvenance } from './gen-ai-usage.js';

// Starting values, to be calibrated per provider from log-only data.
const MIN_RETAINED_RATIO = 0.95;
const MIN_DROP_TOKENS = 2_000;

const MINUTE_MS = 60_000;
const PART_KINDS = [
  'text',
  'functionCall',
  'functionResponse',
  'inlineData',
  'fileData',
  'executableCode',
  'codeExecutionResult',
] as const;

export interface PromptCacheRequest {
  model: string;
  contents: readonly Content[];
  config?: GenerateContentConfig;
}

export interface PromptCacheBreak {
  previousCachedTokens: number;
  cachedTokens: number;
  causes: string[];
}

interface Fingerprint {
  model: string;
  systemHash: string;
  systemChars: number;
  tools: ReadonlyArray<readonly [name: string, hash: string]>;
  toolConfigHash: string;
  thinkingConfigHash: string;
  history: ReadonlyArray<{ hash: string; label: string }>;
}

/** One request as sent; pass it back to `completeAttempt` once it succeeds. */
export interface PromptCacheAttempt {
  readonly request: () => PromptCacheRequest;
  readonly rewriteSeq: number;
  readonly cacheLifetimeMs?: number;
}

interface Baseline {
  readonly fingerprint: Fingerprint;
  readonly cachedTokens: number;
  readonly completedAt: number;
  readonly cacheLifetimeMs?: number;
}

/**
 * Explains sharp drops in a chat's cached input tokens by comparing each
 * successful request that reported a cached count with the previous one. An
 * attempt that never completes leaves the baseline as it was. Only hashes,
 * counts and tool names are kept.
 */
export class PromptCacheBreakTracker {
  private baseline?: Baseline;
  private rewrites: ReadonlyArray<{ seq: number; reason: string }> = [];
  private nextRewriteSeq = 0;

  /**
   * Records the attempt without reading the request: hashing waits for a
   * successful response that reports a cached count, so it never delays the
   * send and is skipped for attempts that fail or report no count.
   * `cacheLifetimeMs` is the cache lifetime this request asks for, if known.
   */
  beginAttempt(
    request: () => PromptCacheRequest,
    { cacheLifetimeMs }: { cacheLifetimeMs?: number } = {},
  ): PromptCacheAttempt {
    return { request, rewriteSeq: this.nextRewriteSeq, cacheLifetimeMs };
  }

  /** Labels the next history change; only attempts begun after this see it. */
  noteHistoryRewrite(reason: string): void {
    this.rewrites = [...this.rewrites, { seq: this.nextRewriteSeq, reason }];
    this.nextRewriteSeq += 1;
  }

  completeAttempt(
    attempt: PromptCacheAttempt,
    { cachedTokens, now }: { cachedTokens: number | undefined; now: number },
  ): PromptCacheBreak | undefined {
    // Without a count there is nothing to compare, and the request must not
    // become the baseline: the next reported count is compared with the last
    // one, and the rewrites noted so far still explain that comparison.
    if (cachedTokens === undefined) return undefined;
    const current = fingerprint(attempt.request());
    const previous = this.baseline;
    const rewrites = this.rewrites
      .filter(({ seq }) => seq < attempt.rewriteSeq)
      .map(({ reason }) => reason);
    this.rewrites = this.rewrites.filter(
      ({ seq }) => seq >= attempt.rewriteSeq,
    );
    this.baseline = {
      fingerprint: current,
      cachedTokens,
      completedAt: now,
      cacheLifetimeMs: attempt.cacheLifetimeMs,
    };

    if (previous === undefined || !isBreak(previous.cachedTokens, cachedTokens))
      return undefined;
    const causes = describeChanges(previous.fingerprint, current, rewrites);
    return {
      previousCachedTokens: previous.cachedTokens,
      cachedTokens,
      causes:
        causes.length > 0
          ? causes
          : [
              describeUnchanged(
                now - previous.completedAt,
                // The cache entry being read was last refreshed by the
                // previous request, so its lifetime is the one that applies.
                previous.cacheLifetimeMs,
              ),
            ],
    };
  }
}

/** The cached-token count, or undefined when the provider did not report one. */
export function reportedCachedTokens(
  usage: GenerateContentResponseUsageMetadata | undefined,
): number | undefined {
  if (getGenAiUsageProvenance(usage)?.cachedInputTokensReported === false)
    return undefined;
  const count = usage?.cachedContentTokenCount;
  return typeof count === 'number' && Number.isFinite(count) && count >= 0
    ? count
    : undefined;
}

export function formatPromptCacheBreak(
  { previousCachedTokens, cachedTokens, causes }: PromptCacheBreak,
  label: string,
): string {
  const from = previousCachedTokens.toLocaleString('en-US');
  const to = cachedTokens.toLocaleString('en-US');
  return `[prompt-cache] cached input fell ${from} → ${to} (${label}): ${causes.join('; ')}`;
}

function isBreak(previous: number, current: number): boolean {
  return (
    current < previous * MIN_RETAINED_RATIO &&
    previous - current >= MIN_DROP_TOKENS
  );
}

function fingerprint({
  model,
  contents,
  config,
}: PromptCacheRequest): Fingerprint {
  return {
    model,
    systemHash: hash(config?.systemInstruction),
    systemChars: textLength(config?.systemInstruction),
    tools: (config?.tools ?? []).flatMap(toolEntries),
    toolConfigHash: hash(config?.toolConfig),
    thinkingConfigHash: hash(config?.thinkingConfig),
    history: contents.map((content) => ({
      hash: hash(content),
      label: entryLabel(content),
    })),
  };
}

function toolEntries(tool: ToolUnion): Array<readonly [string, string]> {
  const declarations = (tool as Tool).functionDeclarations;
  if (!declarations) return [[Object.keys(tool).join('+'), hash(tool)]];
  return declarations.map(
    (declaration) => [declaration.name ?? '', hash(declaration)] as const,
  );
}

function hash(value: unknown): string {
  return createHash('sha256')
    .update(canonicalJson(value) ?? '')
    .digest('hex');
}

// Keys sorted so key order alone is not a change; JSON drops undefined values
// and the Symbol-keyed markers that history entries carry.
function canonicalJson(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, nested: unknown) =>
    nested !== null && typeof nested === 'object' && !Array.isArray(nested)
      ? Object.fromEntries(
          Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : nested,
  );
}

function textLength(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value))
    return value.reduce((sum: number, item) => sum + textLength(item), 0);
  if (value !== null && typeof value === 'object') {
    const { text, parts } = value as { text?: unknown; parts?: unknown };
    return textLength(text) + textLength(parts);
  }
  return 0;
}

function entryLabel({ role, parts = [] }: Content): string {
  const kinds = new Set(parts.map(partKind));
  return `${role ?? 'unknown'}: ${[...kinds].join('+')}`;
}

function partKind(part: Part): string {
  if (part.thought) return 'thought';
  return PART_KINDS.find((kind) => part[kind] !== undefined) ?? 'other';
}

function describeChanges(
  before: Fingerprint,
  after: Fingerprint,
  rewrites: readonly string[],
): string[] {
  const causes = [
    before.model !== after.model
      ? `model changed (${before.model} → ${after.model})`
      : undefined,
    describeTools(before.tools, after.tools),
    before.systemHash !== after.systemHash
      ? `system instruction changed (${describeCharDelta(after.systemChars - before.systemChars)})`
      : undefined,
    before.toolConfigHash !== after.toolConfigHash
      ? 'tool config changed'
      : undefined,
    before.thinkingConfigHash !== after.thinkingConfigHash
      ? 'thinking settings changed'
      : undefined,
    describeHistory(before.history, after.history, rewrites),
  ];
  return causes.filter((cause): cause is string => cause !== undefined);
}

function describeTools(
  before: Fingerprint['tools'],
  after: Fingerprint['tools'],
): string | undefined {
  const unchanged =
    before.length === after.length &&
    before.every(
      ([name, hash], i) => after[i][0] === name && after[i][1] === hash,
    );
  if (unchanged) return undefined;
  const beforeByName = new Map(before);
  const afterByName = new Map(after);
  const added = [...afterByName.keys()].filter(
    (name) => !beforeByName.has(name),
  );
  const removed = [...beforeByName.keys()].filter(
    (name) => !afterByName.has(name),
  );
  const changed = [...afterByName]
    .filter(
      ([name, hash]) =>
        beforeByName.has(name) && beforeByName.get(name) !== hash,
    )
    .map(([name]) => name);
  const details = [
    added.length > 0 ? `added ${added.join(', ')}` : undefined,
    removed.length > 0 ? `removed ${removed.join(', ')}` : undefined,
    changed.length > 0
      ? `declaration of ${changed.join(', ')} changed`
      : undefined,
  ].filter((detail): detail is string => detail !== undefined);
  return `tools changed (${details.length > 0 ? details.join('; ') : 'order changed'})`;
}

function describeCharDelta(delta: number): string {
  if (delta === 0) return 'same length';
  return `${delta > 0 ? '+' : ''}${delta} chars`;
}

function describeHistory(
  before: Fingerprint['history'],
  after: Fingerprint['history'],
  rewrites: readonly string[],
): string | undefined {
  const index = before.findIndex(
    (entry, i) => i >= after.length || after[i].hash !== entry.hash,
  );
  if (index === -1) return undefined;
  const change =
    index < after.length
      ? `history entry #${index} changed (${after[index].label})`
      : `history shorter than before (${before.length} → ${after.length} entries)`;
  if (rewrites.length === 0) return change;
  return `${change}, expected after ${[...new Set(rewrites)].join(', ')}`;
}

function describeUnchanged(gapMs: number, lifetimeMs?: number): string {
  const lifetime =
    lifetimeMs === undefined
      ? 'cache lifetime unknown'
      : `${gapMs > lifetimeMs ? 'past' : 'within'} the ${minutes(lifetimeMs)} requested cache lifetime`;
  return `prompt unchanged before provider conversion, ${minutes(gapMs)} since the last response (${lifetime})`;
}

function minutes(ms: number): string {
  return `${Math.round(ms / MINUTE_MS)} min`;
}
