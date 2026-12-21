/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as Diff from 'diff';
import type { DiffStat } from './tools.js';

export const DEFAULT_DIFF_OPTIONS: Pick<
  Diff.StructuredPatchOptionsNonabortable,
  'context' | 'ignoreWhitespace'
> = {
  context: 3,
  ignoreWhitespace: true,
};

/**
 * Returns true when the unified diff patch string contains at least one hunk.
 */
export function hasHunks(patch: string): boolean {
  return patch.includes('\n@@ ');
}

/**
 * Creates a unified diff patch with smart whitespace handling.
 *
 * Uses ignoreWhitespace:true first to produce clean diffs when content and
 * whitespace change together. Falls back to ignoreWhitespace:false when no
 * hunks are found, so that whitespace-only edits (e.g. re-indentation) still
 * produce a visible diff instead of "No changes detected".
 */
export function createPatchSmart(
  filename: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
): string {
  const cleanPatch = Diff.createPatch(
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    DEFAULT_DIFF_OPTIONS,
  );

  if (hasHunks(cleanPatch)) {
    return cleanPatch;
  }

  return Diff.createPatch(filename, oldStr, newStr, oldHeader, newHeader, {
    ...DEFAULT_DIFF_OPTIONS,
    ignoreWhitespace: false,
  });
}

function structuredPatchSmart(
  filename: string,
  oldStr: string,
  newStr: string,
  oldHeader?: string,
  newHeader?: string,
): Diff.StructuredPatch {
  const result = Diff.structuredPatch(
    filename,
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    DEFAULT_DIFF_OPTIONS,
  );

  if (result.hunks.length > 0) {
    return result;
  }

  return Diff.structuredPatch(
    filename,
    filename,
    oldStr,
    newStr,
    oldHeader,
    newHeader,
    {
      ...DEFAULT_DIFF_OPTIONS,
      ignoreWhitespace: false,
    },
  );
}

interface PatchCounts {
  addedLines: number;
  removedLines: number;
  addedChars: number;
  removedChars: number;
}

const ZERO_COUNTS: PatchCounts = {
  addedLines: 0,
  removedLines: 0,
  addedChars: 0,
  removedChars: 0,
};

function getPatchCounts(patch: Diff.StructuredPatch): PatchCounts {
  let addedLines = 0;
  let removedLines = 0;
  let addedChars = 0;
  let removedChars = 0;

  patch.hunks.forEach((hunk: Diff.StructuredPatchHunk) => {
    hunk.lines.forEach((line: string) => {
      if (line.startsWith('+')) {
        addedLines++;
        addedChars += line.length - 1;
      } else if (line.startsWith('-')) {
        removedLines++;
        removedChars += line.length - 1;
      }
    });
  });
  return { addedLines, removedLines, addedChars, removedChars };
}

function toDiffStat(model: PatchCounts, user: PatchCounts): DiffStat {
  return {
    model_added_lines: model.addedLines,
    model_removed_lines: model.removedLines,
    model_added_chars: model.addedChars,
    model_removed_chars: model.removedChars,
    user_added_lines: user.addedLines,
    user_removed_lines: user.removedLines,
    user_added_chars: user.addedChars,
    user_removed_chars: user.removedChars,
  };
}

export function getDiffStat(
  fileName: string,
  oldStr: string,
  aiStr: string,
  userStr: string,
): DiffStat {
  const modelStats = getPatchCounts(
    structuredPatchSmart(fileName, oldStr, aiStr, 'Current', 'Proposed'),
  );
  const userStats =
    aiStr === userStr
      ? ZERO_COUNTS
      : getPatchCounts(
          structuredPatchSmart(fileName, aiStr, userStr, 'Proposed', 'User'),
        );

  return toDiffStat(modelStats, userStats);
}

export interface PatchAndDiffStat {
  fileDiff: string;
  diffStat: DiffStat;
}

export function createPatchAndDiffStat(
  fileName: string,
  oldStr: string,
  aiStr: string,
  userStr: string,
  oldHeader?: string,
  newHeader?: string,
): PatchAndDiffStat {
  if (aiStr === userStr) {
    const patch = structuredPatchSmart(
      fileName,
      oldStr,
      userStr,
      oldHeader,
      newHeader,
    );
    return {
      fileDiff: Diff.formatPatch(patch),
      diffStat: toDiffStat(getPatchCounts(patch), ZERO_COUNTS),
    };
  }

  const fileDiff = Diff.formatPatch(
    structuredPatchSmart(fileName, oldStr, userStr, oldHeader, newHeader),
  );
  return {
    fileDiff,
    diffStat: getDiffStat(fileName, oldStr, aiStr, userStr),
  };
}
