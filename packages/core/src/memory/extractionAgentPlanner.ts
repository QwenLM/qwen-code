/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import type { Config } from '../config/config.js';
import { isAsyncHookContextPartText } from '../hooks/async-hook-context.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import { runForkedAgent, getCacheSafeParams } from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { buildFunctionResponseParts } from '../tools/agent/fork-subagent.js';
import type { Content } from '@google/genai';
import {
  MEMORY_CATEGORY_SECTION,
  MEMORY_FRONTMATTER_EXAMPLE,
  TYPES_SECTION_INDIVIDUAL,
  WHAT_NOT_TO_SAVE_SECTION,
} from './prompt.js';
import {
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getAutoMemoryRoot,
  getUserAutoMemoryRoot,
  type ProjectMemoryOwner,
} from './paths.js';
import { AUTO_MEMORY_TYPES, type AutoMemoryType } from './types.js';
import { EXTRACT_TAIL_ENTRIES } from './extract-cadence.js';
import {
  scanAutoMemoryTopicDocuments,
  scanUserAutoMemoryTopicDocuments,
  type ScannedAutoMemoryDocument,
} from './structured-scan.js';
import { ToolNames } from '../tools/tool-names.js';
import { slimCompactionInput } from '../services/compactionInputSlimming.js';
import {
  createMemoryScopedAgentConfig,
  isManagedMemoryIndexPath,
} from './memory-scoped-agent-config.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import {
  formatDateForContext,
  stripSystemReminderBlocks,
} from '../core/environmentContext.js';

const MAX_TOPIC_SUMMARY_CHARS = 280;

const debugLogger = createDebugLogger('AUTO_MEMORY_EXTRACTION_AGENT');

const EXTRACTION_AGENT_SYSTEM_PROMPT = [
  'You are now acting as the managed memory extraction subagent for an AI coding assistant.',
  '',
  'The recent conversation history is already in your context. Analyze only that recent conversation and use it to update persistent managed memory.',
  '',
  'Rules:',
  '- Check the existing memory list for duplicates and read candidate files before updating them.',
  '- When editing an existing memory file, preserve its existing emphasis delimiter style (`_text_` or `*text*`); do not mix styles for italic emphasis within a file. For new files, follow the format reference and keep emphasis style consistent within each file.',
  '- Keep a blank line before and after lists.',
  '- Extract only durable facts stated by the user.',
  "- For an explicit durable rule, copy the rule and its qualifiers verbatim into the body, omitting unrelated context. Keep the user's original scope, ordering, prerequisites, exceptions, and level of obligation.",
  '- Leave unsupported conditions and fallbacks out of every saved field. Ordering by itself leaves outcomes unspecified. Keep temporary tool details out of the saved rule and examples.',
  '- For Why and How to apply, use only further details from the user or an unchanged part of the existing entry. When absent, write "Not specified." for Why and "Follow the rule above." for How to apply.',
  '- Ignore temporary, session-specific, speculative, or question content.',
  '- Keep one-off requests scoped to their current task. Do not turn them, or your own decision to skip saving, into standing preferences.',
  '- If the user explicitly asks the assistant to remember something durable, preserve it.',
  '- Use one of the allowed topics: user, feedback, project, reference.',
  '- Keep entries concise and suitable for bullet points. No leading bullet markers.',
  '- Keep one independently retrievable durable fact or rule per file. Keep a rule and all the conditions and exceptions that govern it in the same file.',
  '- Create a separate file for an independent fact or rule with different usage scenarios, keywords, or staleness.',
  '- Keep each memory body near or below 1,200 characters.',
  '- Choose exactly one fixed category for every memory.',
  '- Add 1-3 usage_scenarios (at most 64 characters each) for future tasks where this memory would help. Do not repeat the description.',
  '- Add 2-6 discriminative retrieval terms or short phrases (at most 64 characters each, unique case-insensitively); prefer domain-qualified phrases over generic single words, with at most 2 exact identifiers last.',
  '- Reuse an existing canonical term or phrase when it fits; otherwise create a new one.',
  '- When updating a file, refresh its description, category, usage_scenarios, and full keyword list from the complete content.',
  '- Do not investigate repository code, git history, or unrelated files.',
  '- Work only from the conversation history in your context and the existing memory files.',
  '- If nothing durable should be saved, make no file changes.',
  '',
  ...TYPES_SECTION_INDIVIDUAL,
  ...WHAT_NOT_TO_SAVE_SECTION,
  ...MEMORY_CATEGORY_SECTION,
  '',
  'Memory file format reference:',
  ...MEMORY_FRONTMATTER_EXAMPLE,
].join('\n');

export interface AutoMemoryExtractionExecutionResult {
  touchedTopics: AutoMemoryType[];
  /** True when at least one file inside the project-level memory root was written/edited. */
  touchedProjectScope: boolean;
  /** True when at least one file inside the user-level memory root was written/edited. */
  touchedUserScope: boolean;
  systemMessage?: string;
  hasToolActivity: boolean;
  extractorEngaged?: boolean;
  failure?: { error: unknown; reconcileAll?: boolean };
}

/**
 * Drop runtime reminders, async hook output and reasoning while preserving tool traffic,
 * which tells the extractor when the turn only read existing memory.
 * The resulting history must end with a model text message.
 */
function buildAgentHistory(history: Content[]): Content[] {
  const sanitized = history.flatMap((message) => {
    const parts = (message.parts ?? []).flatMap((part) => {
      if (part.thought) return [];
      if (typeof part.text !== 'string') return [part];
      if (message.role === 'user' && isAsyncHookContextPartText(part.text)) {
        return [];
      }
      const text = stripSystemReminderBlocks(part.text).trim();
      return text ? [{ ...part, text }] : [];
    });
    return parts.length > 0 ? [{ ...message, parts }] : [];
  });
  if (sanitized.length === 0) return [];
  const last = sanitized[sanitized.length - 1];
  if (last.role === 'model') {
    const openCalls = (last.parts ?? []).filter((part) => part.functionCall);
    if (openCalls.length === 0) return sanitized;
    return [
      ...sanitized,
      {
        role: 'user' as const,
        parts: buildFunctionResponseParts(
          last,
          'Background extraction started.',
        ),
      },
      { role: 'model' as const, parts: [{ text: 'Acknowledged.' }] },
    ];
  }
  // The tail is a `user` turn — an unanswered prompt or tool responses.
  // Sanitization above can delete whole messages, so this turn may be the one
  // that triggered extraction; popping it would silently cost the extractor
  // the most recent content and can also leave an earlier `functionCall`
  // dangling at the tail. Appending the model ack satisfies the same
  // user/model alternation the task prompt needs without discarding anything.
  return [
    ...sanitized,
    { role: 'model' as const, parts: [{ text: 'Acknowledged.' }] },
  ];
}

function truncate(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

async function buildExistingMemoryContext(
  projectRoot: string,
  owner?: ProjectMemoryOwner,
): Promise<{
  topicSummaries: string;
  keywordVocabularySnapshot: string;
}> {
  // Deliberately capped, unlike recall (recall.ts) and forget (forget.ts):
  // every doc is rendered into the extraction agent's task prompt below, so
  // an uncapped scan would grow that prompt without bound. Anything past the
  // cap stays reachable — the agent holds read_file/grep/glob/ls.
  // User-level scan is best-effort: a read failure on `~/.qwen/memories/`
  // must not deny the extraction agent its view of existing project-level
  // memories (which it uses to avoid creating duplicates).
  const [projectDocs, userDocs] = await Promise.all([
    scanAutoMemoryTopicDocuments(projectRoot, owner),
    scanUserAutoMemoryTopicDocuments().catch((error: unknown) => {
      debugLogger.warn(
        `User-level auto-memory scan failed; extraction agent will see project-level summaries only: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }),
  ]);

  const renderDoc = (doc: (typeof projectDocs)[number], scope: string) => {
    const body = truncate(
      doc.body === '_No entries yet._' ? '' : doc.body,
      MAX_TOPIC_SUMMARY_CHARS,
    );
    return [
      `- [${doc.title}](${doc.relativePath}) — ${doc.description || '(no description)'}`,
      `  scope=${scope}`,
      `  topic=${doc.type}`,
      `  path=${doc.filePath}`,
      `  current=${body || '(empty)'}`,
    ].join('\n');
  };

  const docs: ScannedAutoMemoryDocument[] = [...userDocs, ...projectDocs];
  const blocks = [
    ...userDocs.map((doc) => renderDoc(doc, 'user')),
    ...projectDocs.map((doc) => renderDoc(doc, 'project')),
  ];

  return {
    topicSummaries: blocks.join('\n\n'),
    keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(docs, {
      scopes: ['user', 'project'],
    }),
  };
}

function buildTaskPrompt(
  projectMemoryRoot: string,
  userMemoryRoot: string,
  topicSummaries: string,
  keywordVocabularySnapshot: string,
): string {
  return [
    'Managed memory has TWO directories. Choose which one to write each memory into using the per-type `<scope>` guidance in your system instructions:',
    `- USER memory (cross-project, durable knowledge about who the user is): \`${userMemoryRoot}\``,
    `- PROJECT memory (this project only): \`${projectMemoryRoot}\``,
    '',
    'Scan the recent conversation history in your context and update durable managed memory in whichever directory each memory belongs.',
    '',
    // Inherited history is scrubbed of `<system-reminder>` blocks above, and
    // those are the only place a date reaches the model (the startup prelude
    // and the per-turn refresh). Passing extraHistory also suppresses the
    // fork's own env bootstrap, so the date has to be stated here or the
    // "convert relative dates to absolute ones" instruction is unanswerable.
    `Today's date is ${formatDateForContext()} — use it to turn any relative date in the history into an absolute one before saving.`,
    '',
    'Available tools in this run: `read_file`, `grep_search`, `glob`, and `write_file`/`edit` for paths inside EITHER managed memory directory above.',
    '- Do not use any other tools.',
    '- You have a limited turn budget. `edit` requires a prior `read_file` of the same file, so the efficient strategy is: first issue all reads in parallel for every file you might update; then issue all `write_file`/`edit` calls in parallel. Do not interleave reads and writes across multiple turns.',
    '- You MUST only use content from the recent conversation history in your context plus the current managed memory files.',
    '- Do not inspect repository code, git history, or unrelated files.',
    `- Treat files under the top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory in either managed memory root as protected read-only records. You may read them to avoid duplicates, but never modify, overwrite, rename, merge into, or delete them.`,
    '- Prefer updating an existing writable memory file in place over creating a duplicate or a dated/versioned sibling file (e.g., `project/*_YYYYMMDD.md`) when an ongoing initiative or decision advances. Check both directories for an existing entry before creating a new one.',
    '- When the user explicitly corrects a durable fact in a writable entry, update that entry before finishing.',
    '- Keep one durable memory per file under `user/`, `feedback/`, `project/`, or `reference/` inside the chosen directory.',
    '',
    '## How to save memories',
    '',
    'Write or update the topic files in the directory chosen by each type `<scope>`, using the required frontmatter format. Finish after the topic writes.',
    `The runtime regenerates \`${AUTO_MEMORY_INDEX_FILENAME}\` after your writes. Do not edit or write either root index. Read it only if needed for deduplication.`,
    '- If nothing durable should be saved, make no file changes.',
    '',
    '## Existing memory files (across both directories)',
    '',
    topicSummaries || '(none yet)',
    '',
    keywordVocabularySnapshot,
  ].join('\n');
}

/**
 * Derive which memory topics + scopes were touched from the list of file
 * paths written during the agent run. Avoids requiring JSON output from
 * the agent.
 */
function touchedTopicsFromFilePaths(
  filePaths: string[],
  projectMemoryRoot: string,
  writesOnly = false,
): {
  topics: AutoMemoryType[];
  touchedProjectScope: boolean;
  touchedUserScope: boolean;
} {
  // Receipts contain the tool argument. Resolve aliases to the actual store,
  // then normalize both separator styles for Windows tool calls.
  const canon = (value: string): string => value.replace(/\\/g, '/');
  const realPath = (value: string): string => {
    try {
      return canon(realpathSync(value));
    } catch {
      return canon(value);
    }
  };
  const roots = [
    { scope: 'project', path: projectMemoryRoot },
    { scope: 'user', path: getUserAutoMemoryRoot() },
  ].map(({ scope, path }) => ({
    scope,
    literal: canon(path),
    resolved: realPath(path),
  }));
  const topicSet = new Set<AutoMemoryType>();
  const touchedScopes = new Set<string>();

  for (const filePath of filePaths) {
    const resolved = realPath(filePath);
    const literal = canon(filePath);
    const resolvedRoot = roots.find((root) =>
      resolved.startsWith(root.resolved + '/'),
    );
    const root =
      resolvedRoot ??
      roots.find((root) => literal.startsWith(root.literal + '/'));
    if (!root) continue;
    const rel = resolvedRoot
      ? resolved.slice(root.resolved.length + 1)
      : literal.slice(root.literal.length + 1);
    if (
      writesOnly &&
      (rel === AUTO_MEMORY_INDEX_FILENAME || !rel.endsWith('.md'))
    ) {
      continue;
    }
    touchedScopes.add(root.scope);
    const segment = rel.split('/')[0] as AutoMemoryType;
    if (AUTO_MEMORY_TYPES.includes(segment)) topicSet.add(segment);
  }
  return {
    topics: [...topicSet],
    touchedProjectScope: touchedScopes.has('project'),
    touchedUserScope: touchedScopes.has('user'),
  };
}

/**
 * #13004: the parked skipped slice and the captured tail both come from the
 * same live history, and the tail usually still holds the slice — the skip
 * window (≤ half the tail) makes that the common case, not the exception.
 * Concatenating both then forks those turns twice. The slice is raw while the
 * tail is curated and slimmed, so coverage cannot come from raw offsets or
 * whole-entry equality. The caller slims the slice exactly as the capture
 * does, and coverage is proved over each side's flattened part sequence —
 * curation merges adjacent user entries but never rewrites their parts:
 *
 * - The tail may begin before the slice (the close-flush shape, where the
 *   tail is the whole short history): the whole slice then appears as one
 *   contiguous run inside the tail, so drop it entirely.
 * - The tail may begin inside the slice: a suffix of the slice, starting at
 *   one of its entries, is then the tail's prefix; the whole overlap must
 *   match, so a single repeated value cannot cut turns the tail never held.
 *
 * When neither proof holds (curation dropped an invalid model turn inside the
 * slice), the slice passes through whole — a duplicate, never a loss.
 */
function uncoveredParkedPrefix(
  skippedHistory: Content[],
  capturedTail: Content[],
): Content[] {
  if (skippedHistory.length === 0 || capturedTail.length === 0) {
    return skippedHistory;
  }
  // Texts, tool names, tool arguments and media payloads survive the
  // capture's shallow copy unchanged. A part with none of them has no stable
  // key and blocks every
  // proof it falls in, failing safe toward a duplicate. Arguments keep the
  // key injective: two `read_file` calls on different paths are not the same
  // turn.
  const partKey = (part: NonNullable<Content['parts']>[number]): string => {
    if (typeof part.text === 'string') return `text:${part.text}`;
    if (part.functionCall) {
      return `call:${part.functionCall.name ?? ''}:${JSON.stringify(
        part.functionCall.args ?? null,
      )}`;
    }
    if (part.functionResponse) {
      return `response:${part.functionResponse.name ?? ''}:${
        part.functionResponse.id ?? ''
      }`;
    }
    if (part.inlineData) {
      return `media:${part.inlineData.mimeType ?? ''}:${part.inlineData.data ?? ''}`;
    }
    if (part.fileData) {
      return `file:${part.fileData.mimeType ?? ''}:${part.fileData.fileUri ?? ''}`;
    }
    return '';
  };
  const flatten = (entries: Content[]) => {
    const keys: string[] = [];
    const entryStarts: number[] = [];
    for (const entry of entries) {
      entryStarts.push(keys.length);
      for (const part of entry.parts ?? []) {
        const key = partKey(part);
        keys.push(key === '' ? '' : `${entry.role ?? ''}|${key}`);
      }
    }
    return { keys, entryStarts };
  };
  const slice = flatten(skippedHistory);
  const tail = flatten(capturedTail).keys;
  const runMatches = (from: number, tailStart: number, count: number) => {
    for (let k = 0; k < count; k++) {
      const key = slice.keys[from + k];
      if (key === '' || key !== tail[tailStart + k]) return false;
    }
    return true;
  };

  const count = slice.keys.length;
  for (let start = 0; count > 0 && start + count <= tail.length; start++) {
    if (runMatches(0, start, count)) return [];
  }
  for (let i = skippedHistory.length - 1; i >= 1; i--) {
    const from = slice.entryStarts[i];
    const overlap = count - from;
    if (overlap > 0 && overlap <= tail.length && runMatches(from, 0, overlap)) {
      return skippedHistory.slice(0, i);
    }
  }
  return skippedHistory;
}

/**
 * Opt-in stable extractor input (#15493): the parent's CURATED history and the
 * index this run's input starts at. The start index is pinned per extraction
 * epoch, so consecutive runs send a byte-identical prefix before the task
 * prompt and the provider's implicit prefix cache can be reused. See
 * `extract-window.ts` for the epoch rules.
 */
export interface AutoMemoryExtractionHistoryWindow {
  curatedHistory: Content[];
  windowStart: number;
}

export async function runAutoMemoryExtractionByAgent(
  config: Config,
  projectRoot: string,
  skippedHistory: Content[] = [],
  abortSignal?: AbortSignal,
  owner = config.getProjectMemoryOwner?.(),
  historyWindow?: AutoMemoryExtractionHistoryWindow,
): Promise<AutoMemoryExtractionExecutionResult> {
  abortSignal?.throwIfAborted();
  const cacheSafe = getCacheSafeParams(config.getSessionId());
  if (!cacheSafe) {
    throw new Error(
      'runAutoMemoryExtractionByAgent: no cache-safe params available; ' +
        'extraction must run after a completed main turn.',
    );
  }
  // Render the parked slice as the capture rendered the tail: the same
  // placeholders keep stripped media from shipping again, and let media
  // entries prove coverage.
  const parked =
    skippedHistory.length === 0
      ? []
      : slimCompactionInput(
          skippedHistory,
          config.getEffectiveInputModalities(),
        ).slimmedHistory;
  let extraHistory: Content[];
  if (historyWindow) {
    // With a coverage cursor the window seed is never later than the last
    // covered curated index, so a parked #13004 slice normally sits inside it.
    // A first or rebased epoch has no coverage yet and seeds at the last-40
    // tail, which can sit after the parked turns — so prove coverage with the
    // existing content proof instead of trusting the window. The unproven
    // residue is the older prefix of the parked slice, so it stays BEFORE the
    // window entries, matching main's [residue, tail] order: the model reads
    // history in order, and appending older turns after newer ones (an old
    // instruction after its correction) can invert precedence. On a
    // coverage-less or evicted-pin run the prefix cache is being established
    // anyway; steady-state runs keep byte-identical pinned prefixes.
    const windowEntries = slimCompactionInput(
      historyWindow.curatedHistory.slice(historyWindow.windowStart),
      config.getEffectiveInputModalities(),
    ).slimmedHistory;
    extraHistory = buildAgentHistory([
      ...uncoveredParkedPrefix(parked, windowEntries),
      ...windowEntries,
    ]);
  } else {
    const tail = cacheSafe.history.slice(-EXTRACT_TAIL_ENTRIES);
    extraHistory = buildAgentHistory([
      ...uncoveredParkedPrefix(parked, tail),
      ...tail,
    ]);
  }

  const { topicSummaries, keywordVocabularySnapshot } =
    await buildExistingMemoryContext(projectRoot, owner);
  const projectMemoryRoot = getAutoMemoryRoot(projectRoot, owner);
  const userMemoryRoot = getUserAutoMemoryRoot();
  const scopedConfig = createMemoryScopedAgentConfig(
    config,
    projectRoot,
    {
      protectPinnedMemory: true,
      protectMemoryIndexes: true,
      // Same read confinement the two sibling memory agents pass for this
      // read-only-memory job (remember.ts, user-dream-agent-planner.ts). The task
      // prompt already forbids inspecting repository code; without this the
      // prompt would be the only thing standing between the inherited (untrusted)
      // history and read_file/grep_search over the whole filesystem. Reads inside
      // both managed memory roots stay allowed, and `buildExistingMemoryContext`
      // above runs in the parent, so this does not narrow the parent's own scan.
      restrictReadsToMemoryPaths: true,
    },
    owner,
  );

  const result = await runForkedAgent({
    name: 'managed-auto-memory-extractor',
    config: scopedConfig,
    taskPrompt: buildTaskPrompt(
      projectMemoryRoot,
      userMemoryRoot,
      topicSummaries,
      keywordVocabularySnapshot,
    ),
    systemPrompt: EXTRACTION_AGENT_SYSTEM_PROMPT,
    maxTurns: config.getMemoryAgentMaxTurns() ?? 5,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? 2,
    tools: [
      ToolNames.READ_FILE,
      ToolNames.GREP,
      ToolNames.GLOB,
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
    ],
    extraHistory,
    abortSignal,
  }).catch((error: unknown) => ({ status: 'rejected' as const, error }));

  if (result.status === 'rejected') {
    // A thrown fork does not return receipts, including when it rejects after
    // a write. The caller can still reconcile both stores from disk.
    return {
      touchedTopics: [],
      touchedProjectScope: false,
      touchedUserScope: false,
      hasToolActivity: false,
      failure: { error: result.error, reconcileAll: true },
    };
  }

  const { topics, touchedProjectScope, touchedUserScope } =
    touchedTopicsFromFilePaths(
      result.filesWritten ?? [],
      projectMemoryRoot,
      true,
    );
  const accessed = touchedTopicsFromFilePaths(
    [...(result.filesRead ?? []), ...(result.filesWritten ?? [])],
    projectMemoryRoot,
  );
  const extractorEngaged =
    accessed.touchedProjectScope || accessed.touchedUserScope;

  return {
    touchedTopics: topics,
    touchedProjectScope,
    touchedUserScope,
    ...(result.status !== 'completed' && {
      failure: {
        error: new Error(
          terminateReasonMessage(
            result.terminateReason,
            'Extraction agent did not complete successfully',
          ),
        ),
      },
    }),
    hasToolActivity:
      extractorEngaged ||
      result.filesTouched.some(
        (filePath) =>
          !isManagedMemoryIndexPath(filePath, projectRoot, {}, owner),
      ),
    extractorEngaged,
    systemMessage:
      topics.length > 0
        ? `Managed auto-memory updated: ${topics.map((t) => `${t}.md`).join(', ')}`
        : undefined,
  };
}
