/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export const MAX_HARNESS_SANITIZED_LENGTH = 200;

/** Matches UUID-like session JSONL filenames (`32-36` hex/hyphen chars). */
export const HARNESS_SESSION_FILE_PATTERN = /^[0-9a-fA-F-]{32,36}\.jsonl$/;

/** Matches UUID-like session IDs (`32-36` hex/hyphen chars). */
export const HARNESS_SESSION_ID_PATTERN = /^[0-9a-fA-F-]{32,36}$/;

function djb2Hash(input: string): number {
  let hash = 5381;
  for (let i = 0; i < input.length; i++) {
    hash = ((hash * 33) ^ input.charCodeAt(i)) | 0;
  }
  return hash;
}

/**
 * Computes the Harness project bucket directory name for `cwd`, matching
 * `packages/harness/core/src/utils/sanitizePath.ts` and
 * `packages/qwen/src/legacy-transcript/legacy-paths.ts`:
 * - Preserves case on all platforms
 * - Replaces every non-alphanumeric character with `-`
 * - Truncates to 200 chars + `-${abs(djb2).toString(36)}` when over 200 chars
 */
export function sanitizeHarnessPath(cwd: string): string {
  const sanitized = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  if (sanitized.length <= MAX_HARNESS_SANITIZED_LENGTH) {
    return sanitized;
  }
  const suffix = Math.abs(djb2Hash(cwd)).toString(36);
  return `${sanitized.slice(0, MAX_HARNESS_SANITIZED_LENGTH)}-${suffix}`;
}

export function isHarnessSessionFilename(filename: string): boolean {
  return HARNESS_SESSION_FILE_PATTERN.test(filename);
}

export function extractHarnessSessionIdFromFilename(
  filename: string,
): string | undefined {
  if (!HARNESS_SESSION_FILE_PATTERN.test(filename)) {
    return undefined;
  }
  return filename.slice(0, -'.jsonl'.length);
}
