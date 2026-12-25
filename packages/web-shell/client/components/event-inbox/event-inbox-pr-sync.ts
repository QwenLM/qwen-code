/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonClient,
  DaemonInboxCase,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import { deriveSessionPrSummary } from '../overview/overview-model';
import { parseGitHubPrUrl } from '../pr-panel/pr-link';
import { acknowledgeSessionPrEventInEventInbox } from './event-inbox-model';
import {
  isInboxDecisionKnownUnavailable,
  syncInboxDecisionCase,
} from './use-inbox-decision-snapshot';

const WAITING_CASE_STATES: ReadonlySet<DaemonInboxCase['state']> = new Set([
  'awaiting_user',
  'deferred',
  'pending',
  'ready',
  'analyzing',
]);
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;

export type InboxPrSyncClient = Partial<
  Pick<DaemonClient, 'listInboxCases' | 'decideInboxCase' | 'getInboxCase'>
>;

export interface SyncSessionPrHandledOptions {
  session: Pick<DaemonSessionSummary, 'sessionId' | 'workspaceCwd' | 'prs'>;
  prUrl?: string;
  includeMergeReady?: boolean;
  skipLocalAck?: boolean;
  client?: InboxPrSyncClient;
  workspaces?: readonly Pick<DaemonWorkspaceCapability, 'id' | 'cwd'>[];
  now?: number;
}

export interface SyncWorkspacePrHandledOptions {
  sessions?: readonly Pick<
    DaemonSessionSummary,
    'sessionId' | 'workspaceCwd' | 'prs'
  >[];
  workspaceCwd: string;
  prUrl: string;
  includeMergeReady?: boolean;
  client?: InboxPrSyncClient;
  workspaces?: readonly Pick<DaemonWorkspaceCapability, 'id' | 'cwd'>[];
  now?: number;
}

function isConflict(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    error.status === 409
  );
}

export function buildInboxPrCorrelationKey(
  workspaceId: string,
  prUrl: string,
): string | undefined {
  const parsed = parseGitHubPrUrl(prUrl);
  if (!parsed) return undefined;
  const host = parsed.host === 'www.github.com' ? 'github.com' : parsed.host;
  const repository = `${host}/${parsed.owner}/${parsed.repo}`.toLowerCase();
  return JSON.stringify([workspaceId, 'pr', repository, parsed.number]);
}

function isWaitingMatchingPrCase(
  item: DaemonInboxCase,
  workspaceId: string,
  correlationKey: string,
): boolean {
  return (
    item.workspaceId === workspaceId &&
    item.correlationKey === correlationKey &&
    WAITING_CASE_STATES.has(item.state) &&
    item.decision?.action !== 'archive_session'
  );
}

async function cancelSingleCase(
  client: DaemonClient,
  item: DaemonInboxCase,
  workspaceId: string,
  correlationKey: string,
): Promise<boolean> {
  try {
    const updated = await client.decideInboxCase(item.id, {
      revision: item.revision,
      choice: 'cancel',
    });
    syncInboxDecisionCase(client, updated);
    return true;
  } catch (error) {
    if (!isConflict(error) || typeof client.getInboxCase !== 'function') {
      return false;
    }
    try {
      const detail = await client.getInboxCase(item.id);
      if (!isWaitingMatchingPrCase(detail.case, workspaceId, correlationKey)) {
        syncInboxDecisionCase(client, detail.case);
        return false;
      }
      const retried = await client.decideInboxCase(detail.case.id, {
        revision: detail.case.revision,
        choice: 'cancel',
      });
      syncInboxDecisionCase(client, retried);
      return true;
    } catch {
      return false;
    }
  }
}

export async function cancelMatchingInboxAgentPrCases(options: {
  client?: InboxPrSyncClient;
  workspaceCwd?: string;
  prUrl?: string;
  workspaces?: readonly Pick<DaemonWorkspaceCapability, 'id' | 'cwd'>[];
}): Promise<number> {
  const { client, workspaceCwd, prUrl, workspaces } = options;
  if (
    !client ||
    !workspaceCwd ||
    !prUrl ||
    !workspaces?.length ||
    typeof client.listInboxCases !== 'function' ||
    typeof client.decideInboxCase !== 'function'
  ) {
    return 0;
  }
  const daemonClient = client as DaemonClient;
  if (isInboxDecisionKnownUnavailable(daemonClient)) {
    return 0;
  }
  const workspaceId = workspaces.find((w) => w.cwd === workspaceCwd)?.id;
  if (!workspaceId) return 0;
  const correlationKey = buildInboxPrCorrelationKey(workspaceId, prUrl);
  if (!correlationKey) return 0;

  const matching: DaemonInboxCase[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const page = await daemonClient.listInboxCases({
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        if (isWaitingMatchingPrCase(item, workspaceId, correlationKey)) {
          matching.push(item);
        }
      }
      if (!page.nextCursor || seenCursors.has(page.nextCursor)) break;
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
    }
  } catch {
    return 0;
  }

  let cancelled = 0;
  for (const item of matching) {
    if (
      await cancelSingleCase(daemonClient, item, workspaceId, correlationKey)
    ) {
      cancelled += 1;
    }
  }
  return cancelled;
}

export function syncSessionPrHandledInEventInbox(
  options: SyncSessionPrHandledOptions,
): Promise<number> {
  const {
    session,
    prUrl,
    includeMergeReady,
    skipLocalAck,
    client,
    workspaces,
    now,
  } = options;
  if (!skipLocalAck) {
    acknowledgeSessionPrEventInEventInbox(session, {
      prUrl,
      includeMergeReady,
      now,
    });
  }
  const targetPrUrl =
    prUrl ??
    deriveSessionPrSummary(session.sessionId, session.prs).prSummary?.prUrl;
  return cancelMatchingInboxAgentPrCases({
    client,
    workspaceCwd: session.workspaceCwd,
    prUrl: targetPrUrl,
    workspaces,
  });
}

export function syncWorkspacePrHandledInEventInbox(
  options: SyncWorkspacePrHandledOptions,
): Promise<number> {
  const {
    sessions,
    workspaceCwd,
    prUrl,
    includeMergeReady,
    client,
    workspaces,
    now,
  } = options;
  if (sessions) {
    for (const session of sessions) {
      if (session.workspaceCwd !== workspaceCwd) continue;
      acknowledgeSessionPrEventInEventInbox(session, {
        prUrl,
        includeMergeReady,
        now,
      });
    }
  }
  return cancelMatchingInboxAgentPrCases({
    client,
    workspaceCwd,
    prUrl,
    workspaces,
  });
}
