/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback } from 'react';
import {
  WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
  WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
  createWorkspaceGitHubPrComment,
  fetchWorkspaceGitHubPrDiscussion,
  fetchWorkspaceGitHubPrFileDiff,
  type DaemonGitHubPullRequestFile,
  type DaemonPrAutomationReport,
} from '@qwen-code/sdk/daemon';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestDraftIcon,
  GitPullRequestIcon,
} from 'lucide-react';
import { PrPanelView, type PrPanelMetadata } from './PrPanelView';
import {
  formatPrAutomationReportForChat,
  formatPrCommentForChat,
  formatPrFileForChat,
} from './pr-add-to-chat';
import type { PrDiscussionAddToChatPayload } from './pr-discussion-types';
import { usePrChatInserter } from './pr-link';
import type { PrPanelTabData, PrTabState } from './pr-tab-persistence';
import { usePrPanelTabMetaUpdater } from './use-pr-panel-integration';

export function PrPanelTabIcon({
  state,
  className,
}: {
  state?: PrTabState;
  className?: string;
}) {
  if (state === 'merged') {
    return <GitMergeIcon className={className} strokeWidth={1.6} />;
  }
  if (state === 'closed') {
    return <GitPullRequestClosedIcon className={className} strokeWidth={1.6} />;
  }
  if (state === 'draft') {
    return <GitPullRequestDraftIcon className={className} strokeWidth={1.6} />;
  }
  return <GitPullRequestIcon className={className} strokeWidth={1.6} />;
}

export function PrPanelTabHost({ tab }: { tab: PrPanelTabData }) {
  const { client, capabilities } = useWorkspace();
  const insertChatText = usePrChatInserter();
  const updateTabMeta = usePrPanelTabMetaUpdater();

  const discussionSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_DISCUSSION_CAPABILITY,
    ) === true;
  const fileDiffSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_FILE_DIFF_CAPABILITY,
    ) === true;

  const fetchFileDiff = useCallback(
    (
      filePath: string,
      opts?: { headSha?: string; refresh?: boolean; signal?: AbortSignal },
    ) =>
      fetchWorkspaceGitHubPrFileDiff(
        client,
        tab.workspaceCwd,
        tab.prNumber,
        filePath,
        {
          ...(tab.repo ? { repo: tab.repo } : {}),
          ...(tab.gitCwd ? { cwd: tab.gitCwd } : {}),
          ...(tab.gitSessionId ? { sessionId: tab.gitSessionId } : {}),
          ...(opts?.headSha ? { headSha: opts.headSha } : {}),
          ...(opts?.refresh ? { refresh: true } : {}),
          ...(opts?.signal ? { signal: opts.signal } : {}),
        },
      ),
    [
      client,
      tab.gitCwd,
      tab.gitSessionId,
      tab.prNumber,
      tab.repo,
      tab.workspaceCwd,
    ],
  );

  const fetchDiscussion = useCallback(
    (opts: { refresh?: boolean; before?: string; signal?: AbortSignal }) =>
      fetchWorkspaceGitHubPrDiscussion(client, tab.workspaceCwd, tab.prNumber, {
        ...(tab.repo ? { repo: tab.repo } : {}),
        ...(tab.gitCwd ? { cwd: tab.gitCwd } : {}),
        ...(tab.gitSessionId ? { sessionId: tab.gitSessionId } : {}),
        ...(opts.refresh ? { refresh: true } : {}),
        ...(opts.before ? { before: opts.before } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      }),
    [
      client,
      tab.gitCwd,
      tab.gitSessionId,
      tab.prNumber,
      tab.repo,
      tab.workspaceCwd,
    ],
  );

  const createComment = useCallback(
    (body: string) =>
      createWorkspaceGitHubPrComment(
        client,
        tab.workspaceCwd,
        tab.prNumber,
        { body },
        {
          ...(tab.repo ? { repo: tab.repo } : {}),
          ...(tab.gitCwd ? { cwd: tab.gitCwd } : {}),
          ...(tab.gitSessionId ? { sessionId: tab.gitSessionId } : {}),
        },
      ),
    [
      client,
      tab.gitCwd,
      tab.gitSessionId,
      tab.prNumber,
      tab.repo,
      tab.workspaceCwd,
    ],
  );

  const handleMetadataLoaded = useCallback(
    (meta: PrPanelMetadata) => {
      updateTabMeta?.(tab.id, meta);
    },
    [tab.id, updateTabMeta],
  );

  const formatDiscussion = useCallback(
    (prNumber: number, payload: PrDiscussionAddToChatPayload) =>
      formatPrCommentForChat({
        prNumber,
        prUrl: tab.prUrl,
        author: payload.author,
        kind: payload.kind,
        state: payload.state,
        path: payload.path,
        line: payload.line,
        commentUrl: payload.commentUrl,
        body: payload.body,
      }),
    [tab.prUrl],
  );

  const formatReport = useCallback(
    (prNumber: number, report: DaemonPrAutomationReport) =>
      formatPrAutomationReportForChat({
        prNumber,
        prUrl: tab.prUrl,
        name: report.name,
        status: report.status,
        verdict: report.verdict,
        summary: report.summary ?? report.body,
        headSha: report.headSha,
        isStale: report.isStale,
        url: report.url,
      }),
    [tab.prUrl],
  );

  const formatFile = useCallback(
    (prNumber: number, file: DaemonGitHubPullRequestFile) =>
      formatPrFileForChat({
        prNumber,
        prUrl: tab.prUrl,
        path: file.path,
        additions: file.additions,
        deletions: file.deletions,
      }),
    [tab.prUrl],
  );

  return (
    <PrPanelView
      workspaceCwd={tab.workspaceCwd}
      prNumber={tab.prNumber}
      prUrl={tab.prUrl}
      repo={tab.repo}
      initialTitle={tab.title}
      initialSection={tab.initialSection}
      initialFragment={tab.initialFragment}
      navigationSeq={tab.navigationSeq}
      gitCwd={tab.gitCwd}
      gitSessionId={tab.gitSessionId}
      onMetadataLoaded={handleMetadataLoaded}
      onAddToChatText={insertChatText ?? undefined}
      formatDiscussionAddToChat={formatDiscussion}
      formatReportAddToChat={formatReport}
      formatFileAddToChat={formatFile}
      discussionSupported={discussionSupported}
      fetchDiscussion={discussionSupported ? fetchDiscussion : undefined}
      createComment={discussionSupported ? createComment : undefined}
      fileDiffSupported={fileDiffSupported}
      fetchFileDiff={fileDiffSupported ? fetchFileDiff : undefined}
    />
  );
}
