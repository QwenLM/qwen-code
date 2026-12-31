/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ArenaAgentResult,
  ArenaDiffSummary,
  ArenaFileChangeSummary,
} from './types.js';
import { isSuccessStatus } from '../runtime/agent-types.js';
import { extractFilePath, unquoteCStylePath } from '../../utils/gitDiff.js';

const DIFF_GIT_PREFIX = 'diff --git ';

/**
 * Parse a unified git diff into file-level and aggregate line-change stats.
 */
export function summarizeUnifiedDiff(
  diff: string | undefined,
): ArenaDiffSummary {
  if (!diff) {
    return { files: [], additions: 0, deletions: 0 };
  }

  const files: ArenaFileChangeSummary[] = [];
  let header = '';
  let metadata: string[] = [];
  let inHunk = false;
  let additions = 0;
  let deletions = 0;

  const finishFile = () => {
    const { oldPrefix, newPrefix, fallback } = parseDiffGitPath(header);
    const path =
      extractFilePath(metadata, oldPrefix, newPrefix) ??
      (header ? fallback : extractFilePath(metadata, '', ''));
    if (path) files.push({ path, additions, deletions });
  };

  for (const line of diff.split('\n')) {
    if (line.startsWith(DIFF_GIT_PREFIX)) {
      finishFile();
      header = line.slice(DIFF_GIT_PREFIX.length);
      metadata = [];
      inHunk = false;
      additions = 0;
      deletions = 0;
    } else if (line.startsWith('@@ ')) {
      inHunk = true;
    } else if (!inHunk) {
      metadata.push(line);
    } else if (line.startsWith('+')) {
      additions++;
    } else if (line.startsWith('-')) {
      deletions++;
    }
  }

  finishFile();

  return {
    files,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
  };
}

/**
 * Build a deterministic approach summary when semantic LLM summarization is
 * unavailable or returns unusable output.
 */
export function buildFallbackApproachSummary(result: ArenaAgentResult): string {
  if (!isSuccessStatus(result.status)) {
    const suffix = result.error ? `: ${result.error}` : '';
    return `Did not produce an applicable result${suffix}.`;
  }

  const diffSummary =
    result.diffSummary ?? summarizeUnifiedDiff(result.diff ?? '');
  if (diffSummary.files.length === 0) {
    return 'No code changes detected.';
  }

  const fileWord = diffSummary.files.length === 1 ? 'file' : 'files';
  const toolWord = result.stats.toolCalls === 1 ? 'tool call' : 'tool calls';
  return `Changed ${diffSummary.files.length} ${fileWord} with ${result.stats.toolCalls} ${toolWord} (${formatLineStats(diffSummary.additions, diffSummary.deletions)}).`;
}

export function formatLineStats(additions: number, deletions: number): string {
  if (additions === 0 && deletions === 0) {
    return 'no line changes';
  }
  return `+${additions}/-${deletions}`;
}

function parseDiffGitPath(header: string) {
  // A mode-only or binary change repeats the same name on both sides.
  // Split at the midpoint so a literal " b/" inside the name is harmless.
  const middle = Math.floor(header.length / 2);
  if (header[middle] === ' ') {
    const left = unquoteCStylePath(header.slice(0, middle));
    const right = unquoteCStylePath(header.slice(middle + 1));
    if (left === right) {
      return { oldPrefix: '', newPrefix: '', fallback: right };
    }
    if (
      left[1] === '/' &&
      right[1] === '/' &&
      left.slice(2) === right.slice(2)
    ) {
      return {
        oldPrefix: left.slice(0, 2),
        newPrefix: right.slice(0, 2),
        fallback: right.slice(2),
      };
    }
  }

  // For different names prefer rename/copy metadata over this fallback.
  const separator = header.endsWith('"') ? ' "b/' : ' b/';
  const index = header.lastIndexOf(separator);
  return {
    oldPrefix: 'a/',
    newPrefix: 'b/',
    fallback:
      index < 0
        ? undefined
        : unquoteCStylePath(header.slice(index + 1)).slice(2),
  };
}
