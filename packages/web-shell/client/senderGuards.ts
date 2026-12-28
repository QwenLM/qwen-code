/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Predicates shared by the sender-pill context and the header-linked
 * navigation gate. Kept in a leaf module so the transcript-reachable context
 * does not import the sidebar/catalog graph.
 */

/** Fail closed until the viewer's lineage resolves from either source. */
export function isSenderLineageResolved(options: {
  matchingSummary?: { parentSessionId?: string };
  currentParentSessionId?: string;
  currentLineageResolved?: boolean;
}): boolean {
  return (
    options.matchingSummary !== undefined ||
    options.currentParentSessionId !== undefined ||
    options.currentLineageResolved === true
  );
}

/** A daemon-link caller must not open as a local session on a colliding path. */
export function isDaemonLinkCallerParent(
  parentSessionId: string | undefined,
  targetSessionId: string | undefined,
): boolean {
  return (
    parentSessionId?.startsWith('daemon-link:') === true &&
    targetSessionId !== undefined &&
    parentSessionId.endsWith(`:${targetSessionId}`)
  );
}
