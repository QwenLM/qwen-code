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
import { normalizePrUrlKey } from '../../utils/autofixPrWatches';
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
const MAX_PAGES = 100;

export type InboxPrSyncClient = Partial<
  Pick<DaemonClient, 'listInboxCases' | 'decideInboxCase' | 'getInboxCase'>
>;

export interface SyncSessionPrHandledOptions {
  session: Pick<DaemonSessionSummary, 'sessionId' | 'workspaceCwd' | 'prs'>;
  prUrl?: string;
  includeMergeReady?: boolean;
  localOnly?: boolean;
  expectedHeadSha?: string;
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
  expectedHeadSha?: string;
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

function isNonRetryableConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const codeOf = (value: unknown): unknown =>
    typeof value === 'object' && value !== null
      ? (value as { code?: unknown }).code
      : undefined;
  const code = codeOf(error) ?? codeOf((error as { body?: unknown }).body);
  return (
    code === 'expected_head_mismatch' || code === 'auto_cancel_not_allowed'
  );
}

function eventRefsKey(
  refs: readonly Pick<DaemonInboxCase['eventRefs'][number], 'id' | 'version'>[],
): string {
  return refs
    .map((r) => `${r.id}\u0000${r.version}`)
    .sort()
    .join('\u0001');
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
  client: InboxPrSyncClient,
  item: DaemonInboxCase,
  expectedHead: string,
): Promise<boolean> {
  const daemonClient = client as DaemonClient;
  try {
    const updated = await daemonClient.decideInboxCase(item.id, {
      revision: item.revision,
      choice: 'cancel',
      expectedHead,
    });
    syncInboxDecisionCase(daemonClient, updated);
    return true;
  } catch (error) {
    if (
      !isConflict(error) ||
      isNonRetryableConflict(error) ||
      typeof daemonClient.getInboxCase !== 'function'
    ) {
      return false;
    }
    try {
      const detail = await daemonClient.getInboxCase(item.id);
      if (
        eventRefsKey(detail.case.eventRefs) !== eventRefsKey(item.eventRefs) ||
        !isWaitingMatchingPrCase(
          detail.case,
          item.workspaceId,
          item.correlationKey,
        )
      ) {
        syncInboxDecisionCase(daemonClient, detail.case);
        return false;
      }
      const retried = await daemonClient.decideInboxCase(detail.case.id, {
        revision: detail.case.revision,
        choice: 'cancel',
        expectedHead,
      });
      syncInboxDecisionCase(daemonClient, retried);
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
  expectedHead?: string;
  workspaces?: readonly Pick<DaemonWorkspaceCapability, 'id' | 'cwd'>[];
}): Promise<number> {
  const { client, workspaceCwd, prUrl, expectedHead, workspaces } = options;
  if (
    !client ||
    !workspaceCwd ||
    !prUrl ||
    !expectedHead ||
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

  const matching = new Map<string, DaemonInboxCase>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex += 1) {
      const page = await daemonClient.listInboxCases({
        correlationKey,
        limit: PAGE_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      for (const item of page.items) {
        if (
          isWaitingMatchingPrCase(item, workspaceId, correlationKey) &&
          !matching.has(item.id)
        ) {
          matching.set(item.id, item);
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
  for (const item of matching.values()) {
    if (await cancelSingleCase(daemonClient, item, expectedHead)) {
      cancelled += 1;
    }
  }
  return cancelled;
}

function sessionPrHeadSha(
  session: Pick<DaemonSessionSummary, 'prs'>,
  prUrl: string | undefined,
): string | undefined {
  if (!prUrl) return undefined;
  const targetKey = normalizePrUrlKey(prUrl);
  if (!targetKey) return undefined;
  for (const pr of session.prs ?? []) {
    if (
      pr.state === 'open' &&
      normalizePrUrlKey(pr.url ?? '') === targetKey &&
      pr.activity?.headSha
    ) {
      return pr.activity.headSha;
    }
  }
  return undefined;
}

export function syncSessionPrHandledInEventInbox(
  options: SyncSessionPrHandledOptions,
): Promise<number> {
  const {
    session,
    prUrl,
    includeMergeReady,
    localOnly,
    expectedHeadSha,
    client,
    workspaces,
    now,
  } = options;
  const targetPrUrl =
    prUrl ??
    deriveSessionPrSummary(session.sessionId, session.prs).prSummary?.prUrl;
  const currentSessionHead = sessionPrHeadSha(session, targetPrUrl);
  if (
    expectedHeadSha &&
    currentSessionHead &&
    currentSessionHead !== expectedHeadSha
  ) {
    return Promise.resolve(0);
  }
  acknowledgeSessionPrEventInEventInbox(session, {
    prUrl,
    includeMergeReady,
    now,
    expectedHeadSha,
  });
  if (localOnly) return Promise.resolve(0);
  const expectedHead =
    expectedHeadSha ?? sessionPrHeadSha(session, targetPrUrl);
  return cancelMatchingInboxAgentPrCases({
    client,
    workspaceCwd: session.workspaceCwd,
    prUrl: targetPrUrl,
    expectedHead,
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
    expectedHeadSha,
    client,
    workspaces,
    now,
  } = options;
  if (!expectedHeadSha) return Promise.resolve(0);
  if (sessions) {
    for (const session of sessions) {
      if (session.workspaceCwd !== workspaceCwd) continue;
      acknowledgeSessionPrEventInEventInbox(session, {
        prUrl,
        includeMergeReady,
        now,
        expectedHeadSha,
      });
    }
  }
  return cancelMatchingInboxAgentPrCases({
    client,
    workspaceCwd,
    prUrl,
    expectedHead: expectedHeadSha,
    workspaces,
  });
}
