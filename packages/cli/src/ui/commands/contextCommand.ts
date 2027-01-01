/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CommandContext,
  type SlashCommand,
  CommandKind,
} from './types.js';
import {
  MessageType,
  type HistoryItemContextUsage,
  type ContextCategoryBreakdown,
  type ContextTier,
  type ContextToolDetail,
  type ContextMemoryDetail,
  type ContextSkillDetail,
  type ContextStartupDetail,
} from '../types.js';
import type { Content, FunctionDeclaration, Part } from '@google/genai';
import type { CompactionThresholds, Config } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { getMainSessionBaseSystemPrompt } from '@qwen-code/qwen-code-core/core/client.js';
import {
  assembleSystemPrompt,
  getCustomSystemPrompt,
} from '@qwen-code/qwen-code-core/core/prompts.js';
import { buildOmniMediaGuidanceSection } from '@qwen-code/qwen-code-core/omni/media-guidance.js';
import {
  buildAvailableSkillsReminder,
  buildSessionStartContextBlock,
  isSkillListingReminder,
  getStartupContextLength,
} from '@qwen-code/qwen-code-core/core/environmentContext.js';
import { DEFAULT_TOKEN_LIMIT } from '@qwen-code/qwen-code-core/core/tokenLimits.js';
import { formatContextFileDisplayPath } from '@qwen-code/qwen-code-core/memory/memoryDiscovery.js';
import { computeThresholds } from '@qwen-code/qwen-code-core/services/chatCompressionService.js';
import {
  estimatePartChars,
  resolveSlimmingConfig,
  TOKEN_TO_CHAR_RATIO,
} from '@qwen-code/qwen-code-core/services/compactionInputSlimming.js';
import {
  contextTokenCounter,
  type CountText,
} from './context-token-counter.js';
import { uiTelemetryService } from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { DiscoveredMCPTool } from '@qwen-code/qwen-code-core/tools/mcp-tool.js';
import { ToolNames } from '@qwen-code/qwen-code-core/tools/tool-names.js';
import { getAllMemoryFilenames } from '@qwen-code/qwen-code-core/utils/memory-constants.js';
import { isSubpath } from '@qwen-code/qwen-code-core/utils/paths.js';
import {
  AUTO_MEMORY_SNAPSHOT_METADATA,
  authorizedMemoryCatalog,
  getAutoMemorySnapshot,
  isMemoryCatalogUpdate,
  projectMemoryCatalogHistory,
  withoutAutoMemorySnapshots,
} from '@qwen-code/qwen-code-core/memory/request-context.js';
import { t } from '../../i18n/index.js';
import * as path from 'node:path';
import { getSanitizedExtensionDisplayName } from '../../utils/extension-mention.js';

/**
 * Classify a token count against the three-tier compaction ladder. Mirrors
 * the gating logic in `chatCompressionService` / `llmChat` so the
 * `/context` output's "current tier" label reflects exactly which tier the
 * runtime would treat the session as sitting in.
 */
function currentTier(
  tokens: number,
  thresholds: CompactionThresholds,
): ContextTier {
  if (tokens >= thresholds.hard) return 'hard';
  if (tokens >= thresholds.auto) return 'auto';
  if (tokens >= thresholds.warn) return 'warn';
  return 'safe';
}

/**
 * Absolute context-file path → its extension-attributed display label.
 *
 * An extension's context file is resident in every request of every session it
 * is active in, and its marker path alone does not say which extension is
 * paying for it (#12030). Built from the live extension list so a row can name
 * the owner instead of an opaque path.
 */
function extensionContextFileOwners(
  config: import('@qwen-code/qwen-code-core').Config,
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
      owners.set(
        absolutePath,
        `${t('Extension')}: ${displayName} · ${fileLabel}`,
      );
    }
  }
  return owners;
}

// 起止标记中的文件路径必须相同。
const CONTEXT_FILE_BLOCK =
  /--- Context from: (.+?) ---\n([\s\S]*?)--- End of Context from: \1 ---/g;

/**
 * Parse concatenated memory content into individual file entries.
 * Memory content format: "--- Context from: <path> ---\n<content>\n--- End of Context from: <path> ---"
 */
interface ParsedMemoryFile {
  detail: ContextMemoryDetail;
  content: string;
}

function parseMemoryFiles(
  countText: CountText,
  memoryContent: string,
  workingDir: string,
  extensionOwners: ReadonlyMap<string, string> = new Map(),
  admissionRoot: string = workingDir,
): ParsedMemoryFile[] {
  if (!memoryContent || memoryContent.trim().length === 0) return [];

  const results: ParsedMemoryFile[] = [];
  // The preview resolves the owning workspace from the session's admission
  // root (status.workspaceRoot), which stays put when session/cd relocates
  // the live cwd. Gate on that same root — not the live working dir — so a
  // row is a link exactly when the client can read it; a global memory file
  // is read through the workspace-independent memory route. Normalize both
  // sides of the global-dir comparison: getGlobalQwenDir() returns an
  // absolute QWEN_HOME verbatim, trailing separator included, while
  // path.dirname() never produces one.
  const root = path.resolve(admissionRoot);
  const globalDir = path.resolve(Storage.getGlobalQwenDir());
  const memoryFilenames = new Set(getAllMemoryFilenames());
  const openablePath = (absolutePath: string): string | undefined =>
    isSubpath(root, absolutePath) ||
    (path.resolve(path.dirname(absolutePath)) === globalDir &&
      memoryFilenames.has(path.basename(absolutePath)))
      ? absolutePath
      : undefined;
  for (const match of memoryContent.matchAll(CONTEXT_FILE_BLOCK)) {
    const filePath = match[1]!;
    const content = match[2]!;
    // Marker paths are relative to the session working directory (where
    // memory discovery ran, which may differ from process.cwd() in
    // ACP/daemon-served sessions); shorten home-dir files to `~/...` so
    // global memory files don't render as `../../..` chains.
    const absolutePath = path.resolve(workingDir, filePath);
    const owner = extensionOwners.get(absolutePath);
    const openPath = openablePath(absolutePath);
    const label =
      owner ?? formatContextFileDisplayPath(absolutePath, workingDir);
    results.push({
      content,
      detail: {
        key: `${results.length}:${label}`,
        // An extension's file is named by its extension rather than by a path
        // under the install directory, which is what makes the row actionable:
        // the reader can disable or migrate that extension.
        path: label,
        tokens: countText(content),
        ...(openPath !== undefined ? { absolutePath: openPath } : {}),
      },
    });
  }

  // If no structured markers found, treat as a single memory block
  if (results.length === 0 && memoryContent.trim().length > 0) {
    results.push({
      content: memoryContent,
      detail: {
        key: '0:memory',
        path: t('memory'),
        tokens: countText(memoryContent),
      },
    });
  }

  return results;
}

/** Inverse of core's `escapeXml`; `&amp;` is decoded last. */
function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

const SKILL_LISTING_ENTRY =
  /<skill>\n<name>\n([\s\S]*?)\n<\/name>[\s\S]*?<\/skill>/g;

interface SkillListingEntryCost {
  /** Name exactly as rendered in the listing (unescaped, original case). */
  name: string;
  content: string;
  tokens: number;
}

interface SkillListingCost {
  /** The whole listing reminder as sent, wrapper included. */
  tokens: number;
  /** Per-entry cost, keyed by lower-cased skill name. */
  byName: Map<string, SkillListingEntryCost>;
}

// Measured from the rendered text rather than re-derived from skill configs,
// so budget trimming and XML escaping are reflected exactly (#12033).
function measureSkillListing(
  text: string,
  countText: CountText,
): SkillListingCost {
  const byName = new Map<string, SkillListingEntryCost>();
  for (const match of text.matchAll(SKILL_LISTING_ENTRY)) {
    const name = unescapeXml(match[1]!);
    byName.set(name.toLowerCase(), {
      name,
      content: match[0],
      tokens: countText(match[0]),
    });
  }
  return { tokens: countText(text), byName };
}

function mergeSkillListing(
  into: SkillListingCost,
  from: SkillListingCost,
): void {
  into.tokens += from.tokens;
  for (const [name, entry] of from.byName) {
    into.byName.set(name, entry);
  }
}

/**
 * Skill-listing reminders that landed *after* the startup prelude. A skill
 * enabled mid-session is announced by a tail `<system-reminder>` carrying an
 * `<available_skills>` block (`buildChangedSkillsReminder`), which
 * `getStartupContextLength` never inspects. Those tokens are listing cost, not
 * conversation, so they are measured here and billed with the startup listing
 * under `skills` — otherwise the entry is billed to `messages` while its
 * detail row prints `0`.
 *
 * Only core's own listing reminders qualify (`isSkillListingReminder`); other
 * text that mentions `<available_skills>` stays in `messages`. A qualifying
 * reminder with no `<skill>` entry is left there too: only measured listings
 * are excluded from `messages`.
 *
 * The scheduler's path-activation block is deliberately not covered:
 * `coreToolScheduler` folds that envelope into `functionResponse.response.output`
 * via `convertToFunctionResponse`, so it never reaches this scan as `part.text`
 * and is billed with its tool result under `messages`. The activated skill
 * still has its own detail row, since `listSkills()` returns it whether or
 * not it is active; that row carries only what a text-part listing billed for
 * it, which is 0 for a skill that was path-gated at startup (#12540).
 */
function measureTailSkillListings(
  conversation: Content[],
  countText: CountText,
): {
  listing: SkillListingCost;
  /** The exact part texts whose cost the listing already carries. */
  billedTexts: Set<string>;
} {
  const listing: SkillListingCost = { tokens: 0, byName: new Map() };
  const billedTexts = new Set<string>();
  for (const content of conversation) {
    for (const part of content.parts ?? []) {
      const text = part.text;
      if (typeof text !== 'string' || !isSkillListingReminder(text)) continue;
      const measured = measureSkillListing(text, countText);
      if (measured.byName.size === 0) continue;
      mergeSkillListing(listing, measured);
      billedTexts.add(text);
    }
  }
  return { listing, billedTexts };
}

type StartupKind = ContextStartupDetail['kind'];
const startupLabels: Record<StartupKind, string> = {
  mcp_instructions: 'MCP server instructions',
  agent_roster: 'Agent roster',
  environment: 'Environment',
  git_snapshot: 'Git snapshot',
  deferred_tools: 'Deferred tools',
  other: 'Other',
};

function startupKind(text: string): StartupKind {
  const body = text.replace(/^<system-reminder>\s*/, '');
  if (body.startsWith('The text below was supplied by the MCP server.'))
    return 'mcp_instructions';
  if (body.startsWith('Agent roster: available subagent_type values.'))
    return 'agent_roster';
  if (
    body.startsWith("Today's date is ") ||
    body.startsWith(
      'This is the Qwen Code. We are setting up the context for our chat.',
    )
  )
    return 'environment';
  if (body.startsWith('Git snapshot at conversation start.'))
    return 'git_snapshot';
  if (body.startsWith('The following tools are reachable through '))
    return 'deferred_tools';
  return 'other';
}

interface ParsedStartupItem {
  detail: ContextStartupDetail;
  content: string;
}

interface StartupPreludeCost {
  skillListing: SkillListingCost;
  /** Prelude text outside the skill listing (environment context, MCP server instructions, deferred-tools reminder). */
  startupContextTokens: number;
  items: ParsedStartupItem[];
}

function measureStartupPrelude(
  prelude: Content[],
  preludeLength: number,
  countText: CountText,
): StartupPreludeCost {
  const skillListing: SkillListingCost = { tokens: 0, byName: new Map() };
  const items: ParsedStartupItem[] = [];
  const counts = new Map<StartupKind, number>();
  let startupContextTokens = 0;
  for (const content of prelude) {
    for (const part of content.parts ?? []) {
      if (typeof part.text !== 'string') continue;
      if (isSkillListingReminder(part.text)) {
        mergeSkillListing(
          skillListing,
          measureSkillListing(part.text, countText),
        );
      } else {
        const tokens = countText(part.text);
        startupContextTokens += tokens;
        const kind =
          preludeLength === 2 ? 'environment' : startupKind(part.text);
        const ordinal = counts.get(kind) ?? 0;
        counts.set(kind, ordinal + 1);
        items.push({
          content: part.text,
          detail: {
            kind,
            key: `${kind}:${ordinal}`,
            label: startupLabels[kind],
            tokens,
          },
        });
      }
    }
  }
  for (const { detail } of items) {
    if (detail.kind !== 'other' && counts.get(detail.kind) === 1) {
      detail.key = detail.kind;
    }
  }
  return { skillListing, startupContextTokens, items };
}

/**
 * Estimate of a tool response. Only the text-bearing envelope is serialized:
 * qwen-code attaches media to `functionResponse.parts` (an extension to the
 * `@google/genai` schema; see `coreToolScheduler.createFunctionResponsePart`),
 * and `JSON.stringify`ing the whole part would bill that raw base64 as ASCII
 * text, greatly inflating the conversation estimate. Nested
 * media is charged through the same resolution-aware estimator core uses
 * for the carrier (`estimatePartChars` in `compactionInputSlimming`).
 */
const MAX_SAFE_JSON_DEPTH = 32;
const MAX_SAFE_JSON_NODES = 10_000;
const MAX_SAFE_JSON_CHARS = 4 * 1024 * 1024;

function tryUnboxBuiltin(
  value: object,
): { matched: true; result: unknown } | { matched: false } {
  try {
    const time = Date.prototype.getTime.call(value);
    return {
      matched: true,
      result: Number.isNaN(time)
        ? null
        : Date.prototype.toISOString.call(value),
    };
  } catch {
    // Not a genuine Date internal slot.
  }
  try {
    return { matched: true, result: Number.prototype.valueOf.call(value) };
  } catch {
    // Not a genuine Number wrapper.
  }
  try {
    return { matched: true, result: String.prototype.valueOf.call(value) };
  } catch {
    // Not a genuine String wrapper.
  }
  try {
    return { matched: true, result: Boolean.prototype.valueOf.call(value) };
  } catch {
    // Not a genuine Boolean wrapper.
  }
  return { matched: false };
}

function consumeBudget(
  budget: { remaining: number; chars: number },
  chars = 1,
): boolean {
  if (budget.remaining <= 0 || budget.chars < chars) {
    budget.chars = 0;
    return false;
  }
  budget.remaining -= 1;
  budget.chars -= chars;
  return true;
}

function clipTextToBudget(
  text: string,
  budget: { remaining: number; chars: number },
): string {
  if (budget.remaining <= 0 || budget.chars <= 0) return '(truncated)';
  budget.remaining -= 1;
  if (text.length <= budget.chars) {
    budget.chars -= text.length;
    return text;
  }
  const kept = text.slice(0, budget.chars);
  budget.chars = 0;
  return `${kept}… (truncated)`;
}

function safeIsArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function safeArrayLength(arr: unknown[]): number | undefined {
  try {
    const length: unknown = arr.length;
    return typeof length === 'number' && Number.isFinite(length) && length >= 0
      ? length
      : undefined;
  } catch {
    return undefined;
  }
}

function safeUnboxStringValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    try {
      return String.prototype.valueOf.call(value);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function prepareJsonValue(
  value: unknown,
  seen: WeakSet<object>,
  budget: { remaining: number; chars: number },
  depth: number,
): unknown {
  if (typeof value === 'function' || typeof value === 'symbol') {
    consumeBudget(budget, 4);
    return undefined;
  }
  if (typeof value === 'bigint') {
    return clipTextToBudget(value.toString(), budget);
  }
  if (typeof value === 'string') {
    return clipTextToBudget(value, budget);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return consumeBudget(budget, 8) ? value : '(truncated)';
  }
  if (!consumeBudget(budget, 4)) return '(truncated)';
  const builtin = tryUnboxBuiltin(value);
  if (builtin.matched) {
    if (typeof builtin.result === 'string') {
      return clipTextToBudget(builtin.result, budget);
    }
    return consumeBudget(budget, 8) ? builtin.result : '(truncated)';
  }
  if (depth >= MAX_SAFE_JSON_DEPTH) return '(max depth)';
  if (seen.has(value)) return '(circular)';
  seen.add(value);
  try {
    if (safeIsArray(value)) {
      const arr = value as unknown[];
      const length = safeArrayLength(arr);
      if (length === undefined) return '(unreadable)';
      const out: unknown[] = [];
      for (let i = 0; i < length; i++) {
        if (budget.remaining <= 0 || budget.chars <= 0) {
          out.push('(truncated)');
          break;
        }
        let item: unknown;
        try {
          item = arr[i];
        } catch {
          if (!consumeBudget(budget, 12)) {
            out.push('(truncated)');
            break;
          }
          out.push('(unreadable)');
          continue;
        }
        out.push(prepareJsonValue(item, seen, budget, depth + 1));
      }
      return out;
    }
    let keys: string[];
    try {
      keys = Object.keys(value);
    } catch {
      return '(unreadable)';
    }
    const record = value as Record<string, unknown>;
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of keys) {
      if (!consumeBudget(budget, key.length + 4)) {
        out['...'] = '(truncated)';
        break;
      }
      let entry: unknown;
      try {
        entry = record[key];
      } catch {
        out[key] = '(unreadable)';
        continue;
      }
      if (typeof entry === 'function' || typeof entry === 'symbol') continue;
      out[key] = prepareJsonValue(entry, seen, budget, depth + 1);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function safeJsonStringify(value: unknown, space?: number): string {
  try {
    const prepared = prepareJsonValue(
      value,
      new WeakSet<object>(),
      { remaining: MAX_SAFE_JSON_NODES, chars: MAX_SAFE_JSON_CHARS },
      0,
    );
    return JSON.stringify(prepared, null, space) ?? 'null';
  } catch {
    return '"(unserializable)"';
  }
}

function safeReadOwn(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.hasOwn(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

export function safeMediaPartForEstimate(part: Part): Part {
  const record = part as unknown as Record<string, unknown>;
  const rawSig = safeReadOwn(record, 'thoughtSignature');
  const thoughtSignature =
    typeof rawSig === 'string' ? { thoughtSignature: rawSig } : {};
  const inlineRaw = safeReadOwn(record, 'inlineData');
  if (inlineRaw && typeof inlineRaw === 'object' && !safeIsArray(inlineRaw)) {
    const inline = inlineRaw as Record<string, unknown>;
    const mimeRaw = safeUnboxStringValue(safeReadOwn(inline, 'mimeType'));
    const dataRaw = safeUnboxStringValue(safeReadOwn(inline, 'data'));
    if (mimeRaw !== undefined || dataRaw !== undefined) {
      return {
        inlineData: {
          mimeType: mimeRaw && mimeRaw.length > 0 ? mimeRaw : 'binary',
          ...(dataRaw !== undefined ? { data: dataRaw } : {}),
        },
        ...thoughtSignature,
      };
    }
  }
  const fileRaw = safeReadOwn(record, 'fileData');
  if (fileRaw && typeof fileRaw === 'object' && !safeIsArray(fileRaw)) {
    const file = fileRaw as Record<string, unknown>;
    const mimeRaw = safeUnboxStringValue(safeReadOwn(file, 'mimeType'));
    const uriRaw = safeUnboxStringValue(safeReadOwn(file, 'fileUri'));
    if (mimeRaw !== undefined || uriRaw !== undefined) {
      return {
        fileData: {
          mimeType: mimeRaw && mimeRaw.length > 0 ? mimeRaw : 'binary',
          ...(uriRaw !== undefined ? { fileUri: uriRaw } : {}),
        },
        ...thoughtSignature,
      };
    }
  }
  if (inlineRaw && typeof inlineRaw === 'object' && !safeIsArray(inlineRaw)) {
    return { inlineData: { mimeType: 'binary' }, ...thoughtSignature };
  }
  if (fileRaw && typeof fileRaw === 'object' && !safeIsArray(fileRaw)) {
    return { fileData: { mimeType: 'binary' }, ...thoughtSignature };
  }
  return { ...thoughtSignature };
}

export function estimateFunctionResponseTokens(
  part: Part,
  imageTokenEstimate: number,
  countText: CountText,
): number {
  const response = part.functionResponse as unknown as Record<string, unknown>;
  let tokens = countText(
    safeJsonStringify({
      id: safeReadOwn(response, 'id'),
      name: safeReadOwn(response, 'name'),
      response: safeReadOwn(response, 'response'),
    }),
  );
  // Same carrier core's slimmer strips, read the same way.
  const nested = safeReadOwn(response, 'parts');
  if (safeIsArray(nested)) {
    const length = safeArrayLength(nested);
    if (length === undefined) return tokens;
    const maxParts = Math.min(length, MAX_SAFE_JSON_NODES);
    for (let i = 0; i < maxParts; i++) {
      let inner: unknown;
      try {
        inner = nested[i];
      } catch {
        continue;
      }
      if (!inner || typeof inner !== 'object') continue;
      const innerRecord = inner as Record<string, unknown>;
      if (
        safeReadOwn(innerRecord, 'inlineData') ||
        safeReadOwn(innerRecord, 'fileData')
      ) {
        const safeInner = safeMediaPartForEstimate(inner as Part);
        tokens += Math.ceil(
          estimatePartChars(safeInner, imageTokenEstimate) /
            TOKEN_TO_CHAR_RATIO,
        );
      } else {
        const text = safeReadOwn(innerRecord, 'text');
        if (typeof text === 'string') tokens += countText(text);
      }
    }
  }
  return tokens;
}

/**
 * Consume one `skill` response carrying a body that `skills` already bills
 * (`loadedBodiesTokens`). Membership is by body, not by tool name: the Skill
 * tool also returns raw command output for a same-named non-skill command
 * without tracking it — "the result is raw command text, not a skill body"
 * (`tools/skill.ts`) — and tracking is cleared by `/restore`, by compression and
 * by a startup resume that declines to match (`clearLoadedSkillTracking`). Those
 * responses are ordinary conversation content, so a name-keyed skip dropped them
 * out of `messages` and into `unattributed`, which owns nothing. Core accepts the
 * same two shapes when it restores tracking (`restoreLoadedSkillsFromHistory`):
 * the body verbatim, or the body with a suffix appended after a newline.
 */
export function consumeBilledSkillBody(
  part: Part,
  billedSkillBodies: Set<string>,
): boolean {
  if (billedSkillBodies.size === 0) return false;
  const responseObj = safeReadOwn(
    (part.functionResponse ?? {}) as unknown as Record<string, unknown>,
    'response',
  );
  const output =
    responseObj && typeof responseObj === 'object'
      ? safeReadOwn(responseObj as Record<string, unknown>, 'output')
      : undefined;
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

interface ConversationBilling {
  imageTokenEstimate: number;
  /** `buildSkillLlmContent` bodies already billed under `skills`. */
  remainingSkillBodies: Set<string>;
  /** Tail `<available_skills>` reminder texts already billed under `skills`. */
  billedListingTexts: ReadonlySet<string>;
}

/**
 * Content estimate of the conversation after the startup prelude. A part whose
 * cost another category already owns is skipped here: tracked skill bodies and
 * tail skill-listing reminders are both billed under `skills`. Top-level media
 * is charged through the same resolution-aware estimator as the nested carrier:
 * screenshot is the ordinary shape, and leaving it uncounted would hide it from
 * `freeSpace` and `tierTokens`, which read this estimate.
 */
function estimateConversationTokens(
  conversation: Content[],
  billing: ConversationBilling,
  countText: CountText,
): number {
  let tokens = 0;
  // The historical body map bills each distinct body once under skills.
  const remainingSkillBodies = billing.remainingSkillBodies;
  for (const content of conversation) {
    for (const part of content.parts ?? []) {
      if (typeof part.text === 'string') {
        if (billing.billedListingTexts.has(part.text)) continue;
        tokens += countText(part.text);
      } else if (part.inlineData || part.fileData) {
        // Same resolution-aware estimator core uses (#17315): derive from
        // image dimensions when parseable, honor the flat estimate otherwise.
        // No flat floor: /context shows the tier the compaction gate acts
        // on, and the gate's estimators price media this same way. The
        // side-query transport guard's floor is that guard's own, for a 400
        // nothing recovers from (#17321).
        tokens += Math.ceil(
          estimatePartChars(
            safeMediaPartForEstimate(part),
            billing.imageTokenEstimate,
          ) / TOKEN_TO_CHAR_RATIO,
        );
      } else if (part.functionCall) {
        tokens += countText(safeJsonStringify(part.functionCall));
      } else if (part.functionResponse) {
        const responseName = safeReadOwn(
          part.functionResponse as unknown as Record<string, unknown>,
          'name',
        );
        if (
          responseName === ToolNames.SKILL &&
          consumeBilledSkillBody(part, remainingSkillBodies)
        ) {
          continue;
        }
        tokens += estimateFunctionResponseTokens(
          part,
          billing.imageTokenEstimate,
          countText,
        );
      }
    }
  }
  return tokens;
}

function splitStartupReminders(
  contents: Content[],
  boundary: number,
): Content[] {
  const first = contents[0];
  if (!boundary || !first?.parts || boundary >= first.parts.length) {
    return contents;
  }
  return [
    { role: 'user', parts: first.parts.slice(0, boundary) },
    { ...first, parts: first.parts.slice(boundary) },
    ...contents.slice(1),
  ];
}

export interface ResolvedContextToolEntry {
  category: 'builtinTools' | 'mcpTools' | 'skills';
  name: string;
  declaration: FunctionDeclaration;
  tokens: number;
}

export interface ResolvedContextSnapshot {
  modelName: string;
  activeChat:
    | ReturnType<NonNullable<ReturnType<Config['getLlmClient']>>['getChat']>
    | undefined;
  snapshot:
    | ReturnType<
        NonNullable<
          ReturnType<
            NonNullable<ReturnType<Config['getLlmClient']>>['getChat']
          >['getLastPromptSnapshot']
        >
      >
    | undefined;
  countText: CountText;
  history: Content[];
  preludeLength: number;
  compressedPrefixLength: number;
  conversationHistory: Content[];
  imageTokenEstimate: number;
  systemPrompt: {
    base: string;
    mediaGuidance?: string;
    appendPrompt?: string;
    sessionStart: string;
    content: string;
    tokens: number;
    isSnapshot: boolean;
  };
  instructionFiles: ParsedMemoryFile[];
  autoMemory: {
    policy: string;
    catalog: Array<{ text: string; update: boolean; pending: boolean }>;
    tokens: number;
  };
  tools: {
    entries: ResolvedContextToolEntry[];
    declarations: readonly FunctionDeclaration[];
    allToolsTokens: number;
    skillToolDefinitionTokens: number;
  };
  skills: {
    listing: SkillListingCost;
    activeLoadedBodies: Array<{
      name: string;
      content: string;
      tokens: number;
    }>;
    billedListingTexts: Set<string>;
    loadedContentNames: ReadonlyMap<string, string>;
  };
  startupContextItems: ParsedStartupItem[];
  startupContextTokens: number;
  conversationTokens: number;
}

export async function resolveContextSnapshot(
  config: Config,
): Promise<ResolvedContextSnapshot> {
  const modelName = config.getModel() || 'unknown';
  const llmClient = config.getLlmClient?.();
  const activeChat = llmClient?.isInitialized?.()
    ? llmClient.getChat()
    : undefined;
  const snapshot = activeChat?.getLastPromptSnapshot?.();
  const countText = await contextTokenCounter(snapshot?.model ?? modelName);
  const history = snapshot
    ? splitStartupReminders(snapshot.contents, snapshot.startupPartCount)
    : (activeChat?.getHistoryShallow?.() ?? activeChat?.getHistory?.() ?? []);
  // Determine the boundary before filtering; catalog-only entries can disappear.
  const preludeLength = getStartupContextLength(history);
  const prelude = measureStartupPrelude(
    withoutAutoMemorySnapshots(history.slice(0, preludeLength)),
    preludeLength,
    countText,
  );
  const conversationHistory = withoutAutoMemorySnapshots(
    history.slice(preludeLength),
  );
  const compressedPrefixLength =
    getStartupContextLength(conversationHistory) === 0
      ? getStartupContextLength(conversationHistory, {
          includeCompressed: true,
        })
      : 0;
  // Skill-listing reminders appended after the prelude are listing cost, not
  // conversation, and are billed with the startup listing under `skills`.
  const tailSkillListings = measureTailSkillListings(
    conversationHistory,
    countText,
  );

  let systemPromptText: string;
  let baseSystemPrompt = '';
  let mediaGuidance: string | undefined;
  let appendPrompt: string | undefined;
  let sessionStart = '';
  let autoMemory: string;
  let memoryContent: string;

  if (snapshot) {
    systemPromptText = getCustomSystemPrompt(snapshot.systemInstruction);
    // 只有真正进入系统提示词的配置才可单列；其余内容保留在系统提示词中。
    const takeLayer = (value: string) => {
      const text = value.trim();
      const index = systemPromptText.lastIndexOf(text);
      if (!text || index < 0) return '';
      systemPromptText =
        systemPromptText.slice(0, index) +
        systemPromptText.slice(index + text.length);
      return text;
    };
    autoMemory = takeLayer(snapshot.autoMemory);
    memoryContent = takeLayer(snapshot.userMemory);
    // 系统提示词生成后、请求发送前可能刷新扩展。只认实际发送过的已知文件块。
    if (!memoryContent) {
      memoryContent = Array.from(
        snapshot.userMemory.matchAll(CONTEXT_FILE_BLOCK),
        ([block]) => takeLayer(block),
      ).join('\n');
    }
    baseSystemPrompt = systemPromptText;
  } else {
    baseSystemPrompt = getMainSessionBaseSystemPrompt(config);
    mediaGuidance = buildOmniMediaGuidanceSection(config)?.trim() || undefined;
    appendPrompt = config.getAppendSystemPrompt?.()?.trim() || undefined;
    const extra = activeChat?.getSessionStartContext?.();
    sessionStart = extra ? buildSessionStartContextBlock(extra) : '';
    systemPromptText =
      assembleSystemPrompt({
        base: baseSystemPrompt,
        mediaGuidance,
        appendPrompt,
      }) + sessionStart;
    autoMemory = config.getAutoMemoryPrompt();
    memoryContent = config.getUserMemory();
  }
  const systemPromptTokens = countText(systemPromptText);

  const toolRegistry = snapshot ? undefined : config.getToolRegistry();
  const allTools = toolRegistry ? toolRegistry.getAllTools() : [];
  // Match client.ts's declaration source: registered tools can be hidden, and
  // code mode can generate schemas that differ from the registered originals.
  const toolDeclarations =
    snapshot?.declarations ?? toolRegistry?.getFunctionDeclarations() ?? [];
  const toolsJsonStr = JSON.stringify(toolDeclarations);
  const allToolsTokens =
    snapshot && !toolDeclarations.length ? 0 : countText(toolsJsonStr);

  const toolEntries: ResolvedContextToolEntry[] = [];
  let skillToolDefinitionTokens = 0;
  for (const declaration of toolDeclarations) {
    const tool = allTools.find((t) => t.name === declaration.name);
    const tokens = countText(JSON.stringify(declaration));
    const mcpName =
      tool instanceof DiscoveredMCPTool
        ? `${tool.serverName}__${tool.serverToolName || tool.name}`
        : snapshot?.mcpNames.get(declaration.name ?? '');
    if (mcpName) {
      toolEntries.push({
        category: 'mcpTools',
        name: mcpName,
        declaration,
        tokens,
      });
    } else if (declaration.name === ToolNames.SKILL) {
      skillToolDefinitionTokens = tokens;
      toolEntries.push({
        category: 'skills',
        name: declaration.name,
        declaration,
        tokens,
      });
    } else {
      toolEntries.push({
        category: 'builtinTools',
        name: declaration.name!,
        declaration,
        tokens,
      });
    }
  }

  const workingDir = snapshot?.workingDir ?? config.getWorkingDir();
  const instructionFiles = parseMemoryFiles(
    countText,
    memoryContent,
    workingDir,
    extensionContextFileOwners(config, workingDir),
    config.storage.getProjectRoot(),
  );

  const catalog = authorizedMemoryCatalog(config);
  const visible = projectMemoryCatalogHistory(config, history, catalog);
  const pending = snapshot
    ? undefined
    : getAutoMemorySnapshot(visible, catalog);
  const projected = pending
    ? projectMemoryCatalogHistory(
        config,
        [...visible, { role: 'user', parts: [pending] }],
        catalog,
      )
    : visible;
  const catalogParts = projected.flatMap((content) =>
    (content.parts ?? []).flatMap((part) => {
      if (
        !part.text ||
        part.partMetadata?.[AUTO_MEMORY_SNAPSHOT_METADATA] !== true
      )
        return [];
      return [
        {
          text: part.text,
          update: isMemoryCatalogUpdate(part),
          pending: part === pending,
        },
      ];
    }),
  );
  const autoMemoryTokens =
    countText(autoMemory) +
    catalogParts.reduce((sum, part) => sum + countText(part.text), 0);

  const skillTool = allTools.find((tool) => tool.name === ToolNames.SKILL);
  const loadedContentNames: ReadonlyMap<string, string> =
    snapshot?.loadedSkills ??
    (skillTool && 'getLoadedSkillContentNames' in skillTool
      ? (
          skillTool as {
            getLoadedSkillContentNames(): ReadonlyMap<string, string>;
          }
        ).getLoadedSkillContentNames()
      : new Map());
  const imageTokenEstimate = resolveSlimmingConfig(
    config.getChatCompression?.(),
  ).imageTokenEstimate;
  const remainingSkillBodies = new Set(loadedContentNames.keys());
  const conversationTokens = estimateConversationTokens(
    conversationHistory,
    {
      imageTokenEstimate,
      remainingSkillBodies,
      billedListingTexts: tailSkillListings.billedTexts,
    },
    countText,
  );
  const activeLoadedBodies: Array<{
    name: string;
    content: string;
    tokens: number;
  }> = [];
  for (const [content, name] of loadedContentNames) {
    // 压缩或裁剪后，技能注册表可能仍记得请求里已经没有的正文。
    if (snapshot && remainingSkillBodies.has(content)) continue;
    activeLoadedBodies.push({
      name,
      content,
      tokens: countText(content),
    });
  }

  // Before a chat exists there is no prelude to read; measure the listing the
  // session would send so the pre-conversation estimate still includes it.
  let skillListing = prelude.skillListing;
  if (!activeChat) {
    const reminder = await buildAvailableSkillsReminder(config);
    if (reminder) {
      skillListing = measureSkillListing(reminder.reminder, countText);
    }
  }
  mergeSkillListing(skillListing, tailSkillListings.listing);

  return {
    modelName,
    activeChat,
    snapshot,
    countText,
    history,
    preludeLength,
    compressedPrefixLength,
    conversationHistory,
    imageTokenEstimate,
    systemPrompt: {
      base: baseSystemPrompt,
      mediaGuidance,
      appendPrompt,
      sessionStart,
      content: systemPromptText,
      tokens: systemPromptTokens,
      isSnapshot: Boolean(snapshot),
    },
    instructionFiles,
    autoMemory: {
      policy: autoMemory,
      catalog: catalogParts,
      tokens: autoMemoryTokens,
    },
    tools: {
      entries: toolEntries,
      declarations: toolDeclarations,
      allToolsTokens,
      skillToolDefinitionTokens,
    },
    skills: {
      listing: skillListing,
      activeLoadedBodies,
      billedListingTexts: tailSkillListings.billedTexts,
      loadedContentNames,
    },
    startupContextItems: prelude.items,
    startupContextTokens: prelude.startupContextTokens,
    conversationTokens,
  };
}

export async function collectContextData(
  config: Config,
  showDetails: boolean,
): Promise<HistoryItemContextUsage> {
  const contentGeneratorConfig = config.getContentGeneratorConfig();
  const contextWindowSize =
    contentGeneratorConfig.contextWindowSize ?? DEFAULT_TOKEN_LIMIT;

  // Prefer the per-session chat's API-reported count. `uiTelemetryService` is
  // a process-global singleton shared by every session in a `serve` daemon, so
  // reading it here reports whichever session most recently completed a turn
  // (#5763). The active chat carries the correct per-session value; fall back
  // to the global singleton only when no chat exists yet (first /context,
  // --continue resume before any send).
  const resolved = await resolveContextSnapshot(config);
  const {
    modelName,
    activeChat,
    snapshot,
    systemPrompt,
    autoMemory,
    tools,
    skills: resolvedSkills,
    startupContextItems: parsedStartupItems,
    startupContextTokens,
    conversationTokens,
  } = resolved;

  const apiTotalTokens =
    snapshot?.promptTokenCount ??
    (activeChat
      ? activeChat.getLastPromptTokenCount()
      : uiTelemetryService.getLastPromptTokenCount());
  // Same per-session preference as the total (#5763 / #12047): the global
  // singleton reports whichever session last completed a turn in a `serve`
  // daemon. Fall back only when no chat exists yet.
  const apiCachedTokens =
    activeChat?.getLastCachedContentTokenCount?.() ??
    uiTelemetryService.getLastCachedContentTokenCount();

  const hasTokenCount = apiTotalTokens > 0;
  const isEstimated =
    !hasTokenCount || activeChat?.isLastPromptTokenCountEstimated() === true;

  const systemPromptTokens = systemPrompt.tokens;
  const allToolsTokens = tools.allToolsTokens;
  const skillToolDefinitionTokens = tools.skillToolDefinitionTokens;

  const builtinTools: ContextToolDetail[] = [];
  const mcpTools: ContextToolDetail[] = [];
  for (const entry of tools.entries) {
    if (entry.category === 'mcpTools') {
      mcpTools.push({ name: entry.name, tokens: entry.tokens });
    } else if (entry.category === 'builtinTools') {
      builtinTools.push({ name: entry.name, tokens: entry.tokens });
    }
  }

  const instructionFiles = resolved.instructionFiles.map((file) => file.detail);
  const instructionFilesTokens = instructionFiles.reduce(
    (sum, f) => sum + f.tokens,
    0,
  );
  const memoryFiles: ContextMemoryDetail[] =
    autoMemory.tokens > 0
      ? [
          {
            key: 'auto-memory',
            path: t('auto memory'),
            tokens: autoMemory.tokens,
          },
        ]
      : [];
  const memoryFilesTokens = autoMemory.tokens;

  const bodyTokensByName = new Map<string, number>();
  for (const { name, tokens } of resolvedSkills.activeLoadedBodies) {
    bodyTokensByName.set(name, (bodyTokensByName.get(name) ?? 0) + tokens);
  }
  const loadedBodiesTokens = [...bodyTokensByName.values()].reduce(
    (sum, tokens) => sum + tokens,
    0,
  );

  const skillManager = config.getSkillManager();
  const skillConfigs =
    !snapshot && skillManager ? await skillManager.listSkills() : [];
  const enabledSkillNames = new Set(
    skillConfigs
      .filter((skill) => config.isSkillEnabled(skill))
      .map((skill) => skill.name.toLowerCase()),
  );
  const skillListing = resolvedSkills.listing;

  const skills: ContextSkillDetail[] = skillConfigs.map((skill) => {
    const listingTokens =
      skillListing.byName.get(skill.name.toLowerCase())?.tokens ?? 0;
    const bodyTokens = bodyTokensByName.get(skill.name);
    const isLoaded = bodyTokens !== undefined;
    return {
      name: skill.name,
      tokens: listingTokens,
      loaded: isLoaded,
      bodyTokens,
    };
  });

  const discoveredNames = new Set(skillConfigs.map((skill) => skill.name));
  for (const [name, bodyTokens] of bodyTokensByName) {
    if (!discoveredNames.has(name)) {
      skills.push({
        name,
        tokens: skillListing.byName.get(name.toLowerCase())?.tokens ?? 0,
        loaded: true,
        bodyTokens,
      });
    }
  }

  // The listing also carries model-invocable commands — a user's own
  // `.qwen/commands/*.toml`, extension saved workflows with `whenToUse` — which
  // `listSkills()` never returns, while their tokens are inside the measured
  // listing that `skillsTokens` bills. Give each one a row so the rows and the
  // category cover the same set. Rows never feed `skillsTokens`: Built-in tools
  // subtracts the Skill tool definition *because* `skills` carries it.
  const rowedNames = new Set(skills.map((s) => s.name.toLowerCase()));
  for (const [key, entry] of skillListing.byName) {
    // Rendered into the listing, so model-invocable by definition. That holds
    // for a skill disabled after the listing went out as well: its entry is
    // still billed under `skills`, so its row must not be filtered away.
    enabledSkillNames.add(key);
    if (rowedNames.has(key)) continue;
    rowedNames.add(key);
    skills.push({ name: entry.name, tokens: entry.tokens, loaded: false });
  }

  const skillsTokens =
    skillToolDefinitionTokens + skillListing.tokens + loadedBodiesTokens;
  const startupContextItems = parsedStartupItems.map((item) => item.detail);

  const thresholds = computeThresholds(
    contextWindowSize,
    config.getAutoCompactThreshold(),
    config.autoCompactTokenLimit,
  );
  // Keep the `(window - auto)` buffer for the legacy three-segment progress
  // bar in ContextUsage.tsx — it visualizes the headroom between the auto
  // threshold and the window edge, which is exactly `contextWindowSize -
  // thresholds.auto`. New consumers should read `breakdown.thresholds`
  // directly.
  const autocompactBuffer = Math.max(
    0,
    Math.round(contextWindowSize - thresholds.auto),
  );

  const rawOverhead =
    systemPromptTokens +
    allToolsTokens +
    instructionFilesTokens +
    memoryFilesTokens +
    skillListing.tokens +
    loadedBodiesTokens +
    startupContextTokens;
  // Everything the session already holds, measured locally: the request
  // overhead plus the conversation after the startup prelude.
  const rawContent = rawOverhead + conversationTokens;

  const mcpToolsTotalTokens = mcpTools.reduce(
    (sum, tool) => sum + tool.tokens,
    0,
  );

  const totalTokens = hasTokenCount ? apiTotalTokens : 0;

  // Keep the tool-category allocation bounded by the declared tool-list estimate.
  const clampDeficit = Math.max(
    0,
    skillToolDefinitionTokens + mcpToolsTotalTokens - allToolsTokens,
  );
  const clampedMcpTools = Math.max(0, mcpToolsTotalTokens - clampDeficit);
  const clampedSkills =
    skillsTokens - Math.max(0, clampDeficit - mcpToolsTotalTokens);
  const clampedBuiltinTools = Math.max(
    0,
    allToolsTokens - skillToolDefinitionTokens - clampedMcpTools,
  );
  // The MCP detail rows sit under the mcp row, so they carry its deficit too.
  const mcpDetailShare =
    mcpToolsTotalTokens > 0 ? clampedMcpTools / mcpToolsTotalTokens : 1;
  const detailMcpTools =
    mcpDetailShare < 1
      ? mcpTools.map((item) => ({
          ...item,
          tokens: Math.round(item.tokens * mcpDetailShare),
        }))
      : mcpTools;

  // Tier classification: prefer the API-reported total when available.
  // When no API call has happened yet (first /context, --continue resume,
  // sub-agent inheritance, or a `/model` switch that zeroes the count while
  // leaving the history intact), classify against everything the session
  // already holds — overhead plus conversation — so neither a system-prompt-
  // heavy nor a history-heavy session silently shows "safe" on the render right
  // before the cheap gate compacts. (R2.2)
  //
  // SCOPE GAP (R5.1): `estimateConversationTokens` is still not the cheap
  // gate's estimator — this file measures with the CJK-aware
  // display counter and skips the parts another category already
  // owns (tracked skill bodies, skill listings), while
  // chatCompressionService uses `estimatePromptTokens(history, ...)` over the
  // real history. The tier can therefore land on the far side of a threshold
  // from the runtime's own answer, for a single render, until a send replaces
  // the estimate with a provider count.
  //
  // TODO: use estimatePromptTokens(history, undefined, 0, 0,
  // imageTokenEstimate) here for same-source-of-truth as the cheap gate.
  const tierTokens = hasTokenCount ? apiTotalTokens : rawContent;
  const freeSpace = Math.max(
    0,
    contextWindowSize - tierTokens - autocompactBuffer,
  );

  const breakdown: ContextCategoryBreakdown = {
    systemPrompt: systemPromptTokens,
    builtinTools: clampedBuiltinTools,
    mcpTools: clampedMcpTools,
    instructionFiles: instructionFilesTokens,
    memoryFiles: memoryFilesTokens,
    skills: clampedSkills,
    startupContext: startupContextTokens,
    messages: conversationTokens,
    cachedTokens: hasTokenCount ? apiCachedTokens : 0,
    freeSpace,
    autocompactBuffer,
    thresholds,
    currentTier: currentTier(tierTokens, thresholds),
  };

  return {
    type: MessageType.CONTEXT_USAGE,
    modelName,
    totalTokens,
    contextWindowSize,
    breakdown,
    builtinTools: showDetails ? builtinTools : [],
    mcpTools: showDetails ? detailMcpTools : [],
    instructionFiles: showDetails ? instructionFiles : [],
    memoryFiles: showDetails ? memoryFiles : [],
    ...(showDetails && { startupContextItems, skillToolDefinitionTokens }),
    skills: showDetails
      ? skills.filter(
          (skill) =>
            skill.loaded || enabledSkillNames.has(skill.name.toLowerCase()),
        )
      : [],
    isEstimated,
    showDetails,
  };
}

/**
 * Format token count for display (e.g. 1234 -> "1.2k", 123456 -> "123.5k")
 */
function fmtTokens(tokens: number): string {
  // 999,950 rounds to 1000.0k, so it belongs in the next unit.
  if (tokens >= 999_950) {
    return `${(tokens / 1_000_000).toFixed(1)}m`;
  }
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return `${tokens}`;
}

/**
 * Format a category row as text: "  label .............. 1.2k tokens (3.4%)"
 */
function fmtCategoryRow(
  label: string,
  tokens: number,
  contextWindowSize: number,
  indent = '  ',
): string {
  const percentage =
    contextWindowSize > 0
      ? ((tokens / contextWindowSize) * 100).toFixed(1)
      : '0.0';
  const right = `${fmtTokens(tokens)} tokens (${percentage}%)`;
  const leftPart = `${indent}${label}`;
  const totalWidth = 56;
  const dots = Math.max(1, totalWidth - leftPart.length - right.length);
  return `${leftPart}${' '.repeat(dots)}${right}`;
}

/** Locale-grouped integer (e.g. 147000 -> "147,000"). */
function formatNum(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

/**
 * Convert a HistoryItemContextUsage to a human-readable text string,
 * mirroring the layout of the interactive ContextUsage component.
 */
export function formatContextUsageText(data: HistoryItemContextUsage): string {
  const {
    modelName,
    totalTokens,
    contextWindowSize,
    breakdown,
    builtinTools,
    mcpTools,
    instructionFiles = [],
    memoryFiles,
    skills,
    isEstimated,
    showDetails,
  } = data;
  const hasTokenCount = totalTokens > 0;
  const memoryLabel =
    breakdown.instructionFiles === undefined ? 'Memory files' : 'Auto memory';

  const lines: string[] = [];
  lines.push('## Context Usage');
  lines.push('');

  if (!hasTokenCount) {
    // After /model, /restore or a resume the history is intact while the
    // provider total is 0; the rows then include the conversation, so the
    // captions must not call them pre-conversation overhead (#12235).
    const includesConversation = breakdown.messages > 0;
    lines.push(
      includesConversation
        ? '*No provider usage yet. These are local estimates, including the conversation.*'
        : '*No API response yet. Send a message to see actual usage.*',
    );
    lines.push('');
    lines.push(
      includesConversation
        ? '**Estimated usage, including the conversation**'
        : '**Estimated pre-conversation overhead**',
    );
    lines.push(
      `Model: ${modelName}  Context window: ${fmtTokens(contextWindowSize)} tokens`,
    );
    lines.push('');
  } else {
    lines.push(
      `Model: ${modelName}  Context window: ${fmtTokens(contextWindowSize)} tokens`,
    );
    lines.push('');
    if (isEstimated) {
      lines.push(
        '*Token usage is estimated until provider usage is received.*',
      );
      lines.push('');
    }
    lines.push(fmtCategoryRow('Used', totalTokens, contextWindowSize));
    if ((breakdown.cachedTokens ?? 0) > 0) {
      lines.push(
        fmtCategoryRow(
          'Cached prefix',
          breakdown.cachedTokens!,
          contextWindowSize,
          '  └ ',
        ),
      );
    }
    lines.push(fmtCategoryRow('Free', breakdown.freeSpace, contextWindowSize));
    lines.push('');
    lines.push('**Compaction thresholds**');
    lines.push(
      `  Effective window:   ${formatNum(breakdown.thresholds.effectiveWindow)}  (window − ${formatNum(contextWindowSize - breakdown.thresholds.effectiveWindow)} reserve)`,
    );
    lines.push(`  Warn threshold:     ${formatNum(breakdown.thresholds.warn)}`);
    lines.push(`  Auto threshold:     ${formatNum(breakdown.thresholds.auto)}`);
    lines.push(`  Hard threshold:     ${formatNum(breakdown.thresholds.hard)}`);
    lines.push(`  Current tier:       ${breakdown.currentTier}`);
    lines.push('');
    lines.push('**Usage by category**');
  }

  lines.push(
    fmtCategoryRow('System prompt', breakdown.systemPrompt, contextWindowSize),
  );
  lines.push(
    fmtCategoryRow('Built-in tools', breakdown.builtinTools, contextWindowSize),
  );
  if (breakdown.mcpTools > 0) {
    lines.push(
      fmtCategoryRow('MCP tools', breakdown.mcpTools, contextWindowSize),
    );
  }
  if (breakdown.instructionFiles !== undefined) {
    lines.push(
      fmtCategoryRow(
        'Instruction files',
        breakdown.instructionFiles,
        contextWindowSize,
      ),
    );
  }
  lines.push(
    fmtCategoryRow(memoryLabel, breakdown.memoryFiles, contextWindowSize),
  );
  lines.push(fmtCategoryRow('Skills', breakdown.skills, contextWindowSize));
  if ((breakdown.startupContext ?? 0) > 0) {
    lines.push(
      fmtCategoryRow(
        'Startup context',
        breakdown.startupContext!,
        contextWindowSize,
      ),
    );
  }
  if (hasTokenCount || breakdown.messages > 0) {
    lines.push(
      fmtCategoryRow('Messages', breakdown.messages, contextWindowSize),
    );
  }

  if (showDetails) {
    const sortedBuiltin = [...builtinTools].sort((a, b) => b.tokens - a.tokens);
    const sortedMcp = [...mcpTools].sort((a, b) => b.tokens - a.tokens);
    const sortedMemory = [...memoryFiles].sort((a, b) => b.tokens - a.tokens);
    const sortedSkills = [...skills].sort((a, b) => {
      if (!a.loaded !== !b.loaded) return a.loaded ? -1 : 1;
      return b.tokens + (b.bodyTokens ?? 0) - (a.tokens + (a.bodyTokens ?? 0));
    });

    if (sortedBuiltin.length > 0) {
      lines.push('');
      lines.push('**Built-in tools**');
      for (const tool of sortedBuiltin) {
        lines.push(
          fmtCategoryRow(tool.name, tool.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedMcp.length > 0) {
      lines.push('');
      lines.push('**MCP tools**');
      for (const tool of sortedMcp) {
        lines.push(
          fmtCategoryRow(tool.name, tool.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (instructionFiles.length > 0) {
      lines.push('', '**Instruction files**');
      for (const file of [...instructionFiles].sort(
        (a, b) => b.tokens - a.tokens,
      )) {
        lines.push(
          fmtCategoryRow(file.path, file.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedMemory.length > 0) {
      lines.push('');
      lines.push('**' + memoryLabel + '**');
      for (const file of sortedMemory) {
        lines.push(
          fmtCategoryRow(file.path, file.tokens, contextWindowSize, '  └ '),
        );
      }
    }
    if (sortedSkills.length > 0) {
      lines.push('');
      lines.push('**Skills**');
      for (const skill of sortedSkills) {
        lines.push(
          fmtCategoryRow(skill.name, skill.tokens, contextWindowSize, '  └ '),
        );
        if (skill.loaded && skill.bodyTokens && skill.bodyTokens > 0) {
          lines.push(
            fmtCategoryRow(
              'body loaded',
              skill.bodyTokens,
              contextWindowSize,
              '    └ ',
            ),
          );
        }
      }
    }
  } else {
    lines.push('');
    lines.push('*Run /context detail for per-item breakdown.*');
  }

  return lines.join('\n');
}

export const contextCommand: SlashCommand = {
  name: 'context',
  get description() {
    return t(
      'Show context window usage breakdown. Use "/context detail" for per-item breakdown.',
    );
  },
  kind: CommandKind.BUILT_IN,
  supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
  action: async (context: CommandContext, args?: string) => {
    const normalizedArgs = args?.trim().toLowerCase();
    const showDetails = normalizedArgs === 'detail' || normalizedArgs === '-d';
    const executionMode = context.executionMode ?? 'interactive';
    const { config } = context.services;
    if (!config) {
      if (executionMode === 'interactive') {
        context.ui.addItem(
          {
            type: MessageType.ERROR,
            text: t('Config not loaded.'),
          },
          Date.now(),
        );
        return;
      }
      return {
        type: 'message',
        messageType: 'error',
        content: t('Config not loaded.'),
      };
    }

    const contextUsageItem = await collectContextData(config, showDetails);

    if (executionMode === 'interactive') {
      context.ui.addItem(contextUsageItem, Date.now());
      return;
    }
    return {
      type: 'message',
      messageType: 'info',
      content: formatContextUsageText(contextUsageItem),
    };
  },
  subCommands: [
    {
      name: 'detail',
      get description() {
        return t('Show per-item context usage breakdown.');
      },
      kind: CommandKind.BUILT_IN,
      supportedModes: ['interactive', 'non_interactive', 'acp'] as const,
      action: async (context: CommandContext) => {
        // Delegate to main action with 'detail' arg to show detailed view
        await contextCommand.action!(context, 'detail');
      },
    },
  ],
};
