/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import * as snippets from '../prompts/snippets.js';

/**
 * Provides the system prompt for the history compression process.
 */
export function getCompressionPrompt(config: Config, omitAnalysis = false): string {
  return snippets.getCompressionPrompt(config.getApprovedPlanPath(), omitAnalysis);
}

// --- Internal Helpers ---

export type CompactSummaryParseMode =
  | 'paired'
  | 'open_only'
  | 'close_only'
  | 'plain'
  | 'empty';

export type CompactSummaryParseResult =
  | { summary: string; mode: Exclude<CompactSummaryParseMode, 'empty'> }
  | { summary: null; mode: 'empty' };

function stripLeadingAnalysisBlock(raw: string): string {
  const trimmedStart = raw.trimStart();
  if (!trimmedStart.startsWith('<analysis>')) return raw;
  const openIndex = raw.length - trimmedStart.length;
  const closeIndex = raw.indexOf('</analysis>', openIndex + '<analysis>'.length);
  if (closeIndex !== -1) {
    return raw.slice(closeIndex + '</analysis>'.length);
  }
  // Unclosed leading `<analysis>` followed by a paired `<summary>...</summary>`:
  // discard the draft prefix so scratchpad prose never leaks into context.
  const summaryIndex = raw.indexOf('<summary>', openIndex + '<analysis>'.length);
  if (
    summaryIndex !== -1 &&
    raw.includes('</summary>', summaryIndex + '<summary>'.length)
  ) {
    return raw.slice(summaryIndex);
  }
  return raw;
}

/**
 * Compact formatter: strip a leading `<analysis>` block (including an unclosed
 * leading `<analysis>` prefix followed by a paired `<summary>`), leaving
 * mid-text `<analysis>` mentions untouched. Formats the first paired summary
 * and classifies untagged/incomplete responses without rejecting them here
 * (the fork compactor runs one format-recovery retry on `empty`).
 */
export function parseCompactSummary(raw: string): CompactSummaryParseResult {
  if (!raw.trim()) return { summary: null, mode: 'empty' };

  const withoutAnalysis = stripLeadingAnalysisBlock(raw);
  const summaryBlock = /<summary>([\s\S]*?)<\/summary>/;
  const mode = summaryBlock.test(withoutAnalysis)
    ? 'paired'
    : withoutAnalysis.includes('<summary>')
      ? 'open_only'
      : withoutAnalysis.includes('</summary>')
        ? 'close_only'
        : 'plain';

  const summary = withoutAnalysis
    .replace(
      summaryBlock,
      (_match, content: string) => `Summary:\n${content.trim()}`,
    )
    .replace(/\n\n+/g, '\n\n')
    .trim();

  return { summary, mode };
}

/** Returns only the formatted summary for callers that do not need its mode. */
export function formatCompactSummary(raw: string): string | null {
  return parseCompactSummary(raw).summary;
}

export interface CompactSummaryMessageOptions {
  /**
   * Append the instruction to resume the last task without asking the user
   * anything or acknowledging the summary.
   */
  suppressFollowUpQuestions?: boolean;
  /**
   * Full transcript path the model can reference if it needs pre-compaction
   * details (exact code snippets, error messages, etc.).
   */
  transcriptPath?: string;
}

/**
 * Wraps a formatted compact summary with a human-readable preamble that
 * tells the model it is resuming a compacted conversation.
 */
export function getCompactSummaryUserMessage(
  summary: string,
  options: CompactSummaryMessageOptions = {},
): string {
  const parts: string[] = [
    'This session is being continued from a previous conversation that ran out of context.',
    'The summary below covers the earlier portion of the conversation.',
    '',
    summary,
  ];

  if (options.transcriptPath) {
    parts.push(
      '',
      `If you need specific details from before compaction (like exact code snippets, error messages, ` +
        `or content you generated), read the full transcript at: ${options.transcriptPath}`,
    );
  }

  if (options.suppressFollowUpQuestions) {
    parts.push(
      '',
      'Continue the conversation from where it left off without asking the user any further questions.',
      'Resume directly — do not acknowledge the summary, do not recap what was happening, ' +
        'do not preface with "I\'ll continue" or similar.',
      'Pick up the last task as if the break never happened.',
    );
  }

  return parts.join('\n');
}
