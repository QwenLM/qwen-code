/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonTranscriptBlock,
} from '@qwen-code/sdk/daemon';
import type { QueuedPrompt } from './components/QueuedPromptDisplay';
import { collectPendingAsyncUserQuestions } from './components/messages/AsyncUserQuestions';
import {
  SESSION_LIST_PAGE_SIZE,
  WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
} from './constants/sessions';
import {
  loadSessionCatalogOnce,
  resolveSessionCatalogRouteKind,
  type SessionCatalogRouteCapabilities,
} from './session-catalog/session-catalog-store';

/**
 * Question ids that still owe an answer in `parentSessionId`: every pending
 * inline async question plus the blocking card's request. Returns null when
 * that session's transcript is not the settled one on screen, so callers keep
 * stored details bindings instead of pruning them against an incomplete view.
 */
export function collectPendingDetailsRequestIds({
  parentSessionId,
  activeSessionId,
  transcriptSettling,
  blocks,
  queuedPrompts,
  blockingRequestId,
}: {
  parentSessionId: string;
  activeSessionId: string | undefined;
  transcriptSettling: boolean;
  blocks: readonly DaemonTranscriptBlock[];
  queuedPrompts: readonly QueuedPrompt[];
  blockingRequestId: string | undefined;
}): ReadonlySet<string> | null {
  if (activeSessionId !== parentSessionId || transcriptSettling) return null;
  const ids = new Set(
    collectPendingAsyncUserQuestions(blocks, queuedPrompts).map(
      (entry) => entry.id,
    ),
  );
  if (blockingRequestId) ids.add(blockingRequestId);
  return ids;
}

/**
 * Confirms a stored details child is still active before "Ask for details"
 * reattaches to it, and forgets the binding when it is not.
 *
 * A child can be archived from any surface (sidebar, overview, activity
 * catalog) or another browser tab, none of which touch this binding. An
 * archived child's load 409s (session_archived), which would otherwise trap
 * every later click. On a query failure fall back to the persisted binding (no
 * worse than trusting it outright).
 */
export async function resolveReusableDetailsChild({
  existingChild,
  parentSessionId,
  workspaceCwd,
  client,
  capabilities,
  forgetDetailsChildren,
}: {
  existingChild: string;
  parentSessionId: string;
  workspaceCwd: string;
  client: DaemonClient;
  capabilities: SessionCatalogRouteCapabilities | undefined;
  forgetDetailsChildren: (childIds: ReadonlySet<string>) => void;
}): Promise<string | undefined> {
  try {
    const page = await loadSessionCatalogOnce(
      client,
      {
        routeKind: resolveSessionCatalogRouteKind(
          client,
          capabilities,
          workspaceCwd,
        ),
        workspaceCwd,
        options: {
          pageSize: SESSION_LIST_PAGE_SIZE,
          archiveState: 'active',
          sourceType: WEB_SHELL_SIDE_TASK_SOURCE_TYPE,
          sourceId: parentSessionId,
        },
      },
      { fresh: true },
    );
    if (page.sessions.some((session) => session.sessionId === existingChild)) {
      return existingChild;
    }
  } catch {
    // Keep the persisted binding when the check cannot run.
    return existingChild;
  }
  forgetDetailsChildren(new Set([existingChild]));
  return undefined;
}
