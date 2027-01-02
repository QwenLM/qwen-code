/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Whether the session lists are known to contain every row.
 *
 * Only a fully loaded list can prove that a session is gone; a list with more
 * pages, a pending load or a failed read cannot.
 */
export function managedSessionListsComplete(input: {
  listLoaded: boolean;
  listLoading: boolean;
  listError: unknown;
  nextCursor?: string;
  unfilteredTruncated: boolean;
}): boolean {
  return (
    input.listLoaded &&
    !input.listLoading &&
    !input.listError &&
    !input.nextCursor &&
    !input.unfilteredTruncated
  );
}
