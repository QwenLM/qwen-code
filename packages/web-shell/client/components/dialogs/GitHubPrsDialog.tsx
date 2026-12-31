/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useCallback, useState } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
  type DaemonGitHubPullRequestsQuery,
} from '@qwen-code/sdk/daemon';
import {
  GitHubPrsContentInner,
  type GitHubPrsContentProps,
} from './GitHubPrsDialogContent';
import { useWorkspacePrSessionLinks } from './github-prs-session-links-daemon';
import { GitHubPrRowActions } from './GitHubPrRowActions';
import { PrDecisionConsole } from './PrDecisionConsole';

// Daemon-free Pull Requests content lives in the sibling content module so the
// Managed host can render it without the daemon SDK. This module is the Daemon
// container: it wires `useWorkspace`, the session-link hook, the per-row Daemon
// actions and the detail decision console.
export {
  GitHubPrsContentInner,
  type GitHubPrsAdapter,
  type GitHubPrsContentProps,
  type PrRowActionsRenderArgs,
} from './GitHubPrsDialogContent';

type DaemonGitHubPrsContentProps = Omit<GitHubPrsContentProps, 'adapter'>;

/**
 * Pull Requests tab content for Daemon sessions. Loads PRs through the current
 * Daemon workspace and renders the Daemon-only row actions and decision
 * console. Managed callers import the daemon-free `GitHubPrsContent` from
 * `./GitHubPrsDialogContent` and supply their own read-only adapter.
 */
export function GitHubPrsContent(props: DaemonGitHubPrsContentProps) {
  const { client, capabilities } = useWorkspace();
  const supportsRefresh =
    capabilities?.features?.includes('workspace_github_prs_refresh') === true;
  const decisionSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
    ) === true;
  const [sessionLinksNonce, setSessionLinksNonce] = useState(0);
  const refreshSessionLinks = useCallback(() => {
    setSessionLinksNonce((value) => value + 1);
  }, []);
  const {
    linksByPrUrl,
    activityByPrUrl,
    recordBoundSession: recordBoundSessionOptimistic,
    stackSessions,
  } = useWorkspacePrSessionLinks(
    props.workspaceCwd,
    (props.reloadNonce ?? 0) + sessionLinksNonce,
  );
  const recordBoundSession = useCallback(
    (prUrl: string, sessionId: string) => {
      recordBoundSessionOptimistic(prUrl, sessionId);
      refreshSessionLinks();
    },
    [recordBoundSessionOptimistic, refreshSessionLinks],
  );
  const listPullRequests = useCallback(
    (query: DaemonGitHubPullRequestsQuery) =>
      client
        .workspaceByCwd(props.workspaceCwd)
        .workspaceGitHubPullRequests(query),
    [client, props.workspaceCwd],
  );
  const detailListFiles = useCallback(
    (prNumber: number, repo?: string) =>
      client
        .workspaceByCwd(props.workspaceCwd)
        .workspaceGitHubPullRequestFiles(
          prNumber,
          undefined,
          undefined,
          ...(repo ? [repo] : []),
        ),
    [client, props.workspaceCwd],
  );
  return (
    <GitHubPrsContentInner
      {...props}
      listPullRequests={listPullRequests}
      detailListFiles={detailListFiles}
      decisionSupported={decisionSupported}
      renderDecisionConsole={(args) => <PrDecisionConsole {...args} />}
      renderPrRowActions={(args) => <GitHubPrRowActions {...args} />}
      supportsRefresh={supportsRefresh}
      onReload={refreshSessionLinks}
      readOnly={false}
      stackSessions={stackSessions}
      linksByPrUrl={linksByPrUrl}
      activityByPrUrl={activityByPrUrl}
      recordBoundSession={recordBoundSession}
    />
  );
}
