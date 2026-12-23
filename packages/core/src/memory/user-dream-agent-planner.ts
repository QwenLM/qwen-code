/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  runForkedAgent,
  type ForkedAgentResult,
} from '../agents/forkedAgent.js';
import { terminateReasonMessage } from '../agents/runtime/terminate-reason.js';
import { ToolNames } from '../tools/tool-names.js';
import {
  AUTO_MEMORY_ARCHIVE_DIRNAME,
  AUTO_MEMORY_INDEX_FILENAME,
  AUTO_MEMORY_PINNED_DIRNAME,
  getUserAutoMemoryRoot,
} from './paths.js';
import { createMemoryScopedAgentConfig } from './memory-scoped-agent-config.js';
import { DREAM_OPERATIONS_FILENAME } from './dream-operations.js';
import {
  analyzeDreamCompactionSafe,
  renderDreamPriorityPromptSection,
  type DreamCompactionPlan,
} from './dream-compaction.js';
import { scanUserAutoMemoryTopicDocuments } from './scan.js';
import { renderWriterKeywordVocabularySnapshot } from './writer-keyword-vocabulary.js';
import {
  MEMORY_CATEGORY_SECTION,
  MEMORY_FRONTMATTER_EXAMPLE,
} from './prompt.js';

const MAX_TURNS = 8;
const MAX_TIME_MINUTES = 5;

const USER_DREAM_SYSTEM_PROMPT = `You are consolidating durable, cross-project User Memory for an AI coding assistant.

You may use only the supplied User Memory directory. Do not infer project-specific facts, inspect project files, or read session transcripts.

Rules:
- Preserve accurate user preferences, background, responsibilities, and personal references.
- Treat files under the top-level \`${AUTO_MEMORY_PINNED_DIRNAME}/\` directory as protected read-only records. Never modify, overwrite, rename, merge into, or delete them.
- Leave the top-level \`${AUTO_MEMORY_ARCHIVE_DIRNAME}/\` directory out of consolidation; never modify, merge, or delete archived files.
- Merge semantic duplicates into one complete canonical file.
- Keep one independently retrievable fact, rule, preference, or reference per file.
- Use description for what the memory says and usage_scenarios for future tasks where it would help.
- Every memory must have one fixed category, 1-3 usage_scenarios, and 2-6 keywords in YAML frontmatter; keep each keyword and usage_scenario at most 64 characters and keywords unique case-insensitively.
- Use discriminative retrieval terms or short phrases; prefer domain-qualified phrases over generic single words and put at most 2 exact identifiers last.
- Compress repeated explanations and incidental logs; split only when resulting parts are useful independently.
- Preserve the complete rule or fact, including applicability, exceptions, evidence, unresolved conflicts, and Why / How to apply when present. Age or length alone never justifies discarding a fact.
- Do not edit MEMORY.md. The runtime rebuilds it after your work.
- If nothing needs consolidation, do nothing.

Memory file format reference:
${MEMORY_FRONTMATTER_EXAMPLE.join('\n')}`;

export function buildUserConsolidationTaskPrompt(
  memoryRoot: string,
  options: {
    keywordVocabularySnapshot?: string;
    batch?: string;
    compactionPlan?: DreamCompactionPlan;
  } = {},
): string {
  const priorityPromptSection = options.compactionPlan
    ? renderDreamPriorityPromptSection(options.compactionPlan)
    : '';
  return [
    `User Memory directory: \`${memoryRoot}\``,
    'This directory already exists. Only read and write inside it.',
    'Do not read any project memory, repository file, or transcript.',
    ...(priorityPromptSection ? ['', priorityPromptSection] : []),
    '',
    '## Inspect and consolidate',
    '',
    options.batch ?? '- List the directory and read relevant topic files.',
    '- Backfill missing `description`, `category`, `usage_scenarios`, and `keywords` from the complete body.',
    '',
    ...MEMORY_CATEGORY_SECTION,
    '',
    '- Keep 2-6 discriminative retrieval terms or short phrases, each at most 64 characters and unique case-insensitively; prefer domain-qualified phrases over generic single words, with at most 2 exact identifiers last.',
    '- Remove duplicate, generic, or corpus-wide hub keywords.',
    '- Refresh `description`, `category`, `usage_scenarios`, and `keywords` whenever body meaning changes.',
    '- Inspect memories over roughly 1,200 characters and remove repeated explanations or incidental investigation logs.',
    '- Strongly compress or split memories over 2,400 characters; split only when each part is useful independently, never at fixed character positions.',
    '- Preserve the current conclusion, applicability, exceptions, evidence, and unresolved conflicts awaiting verification; never discard a fact solely due to age or length.',
    '- Leave concise, unchanged files untouched to avoid needless rewrites.',
    '- Write every new, split, or canonical replacement file before scheduling an old file for deletion.',
    '',
    options.keywordVocabularySnapshot?.trim() ?? '',
    '',
    '## Schedule safe deletions',
    '',
    `If files must be removed, write \`${memoryRoot}/${DREAM_OPERATIONS_FILENAME}\` after all replacement files are valid.`,
    'Use this exact JSON shape with paths relative to User Memory:',
    '`{"version":1,"delete":["feedback/old.md","user/long.md"],"operations":[{"type":"dedupe","sources":["feedback/old.md"],"target":"feedback/canonical.md"},{"type":"split","source":"user/long.md","targets":["user/role.md","user/goals.md"]}]}`',
    '- `delete` lists every old file the runtime should remove.',
    '- `dedupe` lists redundant sources merged into a surviving target.',
    '- `split` lists one old source replaced by at least two surviving targets.',
    '- Every `dedupe` source and `split` source must also appear in `delete`; the runtime rejects the whole manifest otherwise.',
    '- Never delete a stale file without a replacement. For eligible obsolete candidates only, add an `archive` array alongside `delete` and `operations`. Keep archived paths out of `delete`. Use empty arrays for `delete` and `operations` when only archiving.',
    '- Never schedule or modify files under the top-level `pinned/` directory.',
    `- Never schedule or modify files under the top-level \`${AUTO_MEMORY_ARCHIVE_DIRNAME}/\` directory.`,
    `- Never schedule \`${AUTO_MEMORY_INDEX_FILENAME}\`, the operations file, an absolute path, or a path outside User Memory.`,
    `- Do not edit \`${memoryRoot}/${AUTO_MEMORY_INDEX_FILENAME}\`; the runtime validates operations and rebuilds it.`,
    '',
    'Return a brief summary without quoting memory contents.',
  ].join('\n');
}

export async function planUserAutoMemoryDreamByAgent(
  config: Config,
  projectRoot: string,
  abortSignal?: AbortSignal,
  options: { batch?: string; compactionPlan?: DreamCompactionPlan } = {},
): Promise<ForkedAgentResult> {
  const memoryRoot = getUserAutoMemoryRoot();
  const [docs, compactionPlan] = await Promise.all([
    scanUserAutoMemoryTopicDocuments().catch(() => []),
    options.compactionPlan
      ? Promise.resolve(options.compactionPlan)
      : analyzeDreamCompactionSafe(memoryRoot, 'user'),
  ]);
  const scopedConfig = createMemoryScopedAgentConfig(config, projectRoot, {
    includeUserMemory: true,
    includeProjectMemory: false,
    restrictReadsToMemoryPaths: true,
    protectPinnedMemory: true,
  });
  const result = await runForkedAgent({
    name: 'managed-user-memory-dreamer',
    config: scopedConfig,
    taskPrompt: buildUserConsolidationTaskPrompt(memoryRoot, {
      batch: options.batch,
      keywordVocabularySnapshot: renderWriterKeywordVocabularySnapshot(docs, {
        scopes: ['user'],
      }),
      compactionPlan,
    }),
    systemPrompt: USER_DREAM_SYSTEM_PROMPT,
    maxTurns: config.getMemoryAgentMaxTurns() ?? MAX_TURNS,
    maxTimeMinutes: config.getMemoryAgentTimeoutMinutes() ?? MAX_TIME_MINUTES,
    tools: [
      ToolNames.READ_FILE,
      ToolNames.GREP,
      ToolNames.LS,
      ToolNames.WRITE_FILE,
      ToolNames.EDIT,
    ],
    abortSignal,
    suppressChatRecording: true,
  });

  if (result.status !== 'completed') {
    // No cancelled arm: on the only path that produces one, the manager
    // marks the record 'cancelled' before aborting and then skips the
    // error update, so this text would never reach anyone.
    throw new Error(
      terminateReasonMessage(
        result.terminateReason,
        'User Dream agent failed',
        result.loopType,
      ),
    );
  }
  return result;
}
