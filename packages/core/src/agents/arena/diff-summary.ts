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
import { unquoteCStylePath } from '../../utils/gitDiff.js';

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
  let current: ArenaFileChangeSummary | undefined;
  let inHunk = false;

  const finishFile = () => {
    if (!current) return;
    files.push(current);
    current = undefined;
  };

  const ensureFile = (path: string) => {
    if (!current) {
      current = { path, additions: 0, deletions: 0 };
      return;
    }
    current.path = path;
  };

  for (const line of diff.split('\n')) {
    // Hunk content is always prefixed, so this is a file boundary everywhere.
    if (line.startsWith(DIFF_GIT_PREFIX)) {
      finishFile();
      inHunk = false;
      const gitPath = parseDiffGitPath(line);
      if (gitPath) {
        current = { path: gitPath, additions: 0, deletions: 0 };
      }
      continue;
    }

    // The header is ambiguous for paths that contain " b/", these are not.
    if (!inHunk) {
      const renamedPath = parseRenameTarget(line);
      if (renamedPath) {
        ensureFile(renamedPath);
        continue;
      }
    }

    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }

    // Inside a hunk, `--- x` is a removed `-- x` line, not a file header.
    if (!inHunk && line.startsWith('+++ ')) {
      const path = normalizeDiffPath(line.slice(4));
      if (path !== '/dev/null') {
        ensureFile(path);
      }
      continue;
    }

    if (!inHunk && line.startsWith('--- ')) {
      const path = normalizeDiffPath(line.slice(4));
      if (!current && path !== '/dev/null') {
        ensureFile(path);
      }
      continue;
    }

    if (!current) continue;

    if (line.startsWith('+')) {
      current.additions++;
    } else if (line.startsWith('-')) {
      current.deletions++;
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

function normalizeDiffPath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === '/dev/null') {
    return trimmed;
  }
  return unquoteCStylePath(trimmed).replace(/^[ab]\//, '');
}

function parseDiffGitPath(line: string): string | undefined {
  // Git quotes each path separately, so check how the new path is written.
  const separator = line.endsWith('"') ? ' "b/' : ' b/';
  const separatorIndex = line.lastIndexOf(separator);
  if (separatorIndex < 0) {
    // No a/ and b/ prefixes (diff.noprefix). Let the ---/+++ lines name the file.
    return undefined;
  }
  // No trim here: the path runs to the end of the line and may end in a space.
  return unquoteCStylePath(line.slice(separatorIndex + 1)).replace(/^b\//, '');
}

function parseRenameTarget(line: string): string | undefined {
  for (const prefix of ['rename to ', 'copy to ']) {
    if (line.startsWith(prefix)) {
      return unquoteCStylePath(line.slice(prefix.length));
    }
  }
  return undefined;
}
