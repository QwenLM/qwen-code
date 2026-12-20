/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import { useWorkspace } from '@qwen-code/web-shell/daemon-react-sdk';
import { WORKSPACE_GITHUB_PR_DECISION_CAPABILITY } from '@qwen-code/sdk/daemon';
import {
  GitHubPrDetailViewContent,
  type GitHubPrDetailAdapter,
  type GitHubPrDetailViewProps,
} from './GitHubPrDetailViewContent';
import { PrDecisionConsole } from './PrDecisionConsole';

// Daemon-free detail content lives in the sibling content module so the
// Managed host can render it without the daemon SDK. This module is the Daemon
// container: it wires `useWorkspace` and the PR decision console.
export {
  GitHubPrDetailViewContent,
  type GitHubPrDetailAdapter,
  type GitHubPrDetailViewProps,
  type PrDecisionConsoleRenderArgs,
} from './GitHubPrDetailViewContent';

type DaemonGitHubPrDetailViewProps = Omit<
  GitHubPrDetailViewProps,
  'adapter'
> & {
  /** Optional custom adapter; defaults to the Daemon workspace. */
  adapter?: GitHubPrDetailAdapter;
};

/**
 * PR detail view for Daemon sessions. Without an explicit adapter it loads
 * files through the current Daemon workspace and renders the decision console
 * when the workspace advertises the capability. Managed callers import the
 * daemon-free `GitHubPrDetailView` from `./GitHubPrDetailViewContent`.
 */
export function GitHubPrDetailView(props: DaemonGitHubPrDetailViewProps) {
  if (props.adapter) {
    return (
      <GitHubPrDetailViewContent
        {...props}
        listFiles={props.adapter.listFiles}
        decisionSupported={false}
        readOnly={props.adapter.readOnly ?? true}
      />
    );
  }
  return <DaemonGitHubPrDetailView {...props} />;
}

function DaemonGitHubPrDetailView(props: DaemonGitHubPrDetailViewProps) {
  const { client, capabilities } = useWorkspace();
  const decisionSupported =
    capabilities?.features?.includes(
      WORKSPACE_GITHUB_PR_DECISION_CAPABILITY,
    ) === true;
  const listFiles = useMemo(
    () => (prNumber: number, repo?: string) =>
      client
        .workspaceByCwd(props.workspaceCwd)
        .workspaceGitHubPullRequestFiles(
          prNumber,
          props.gitCwd,
          props.gitSessionId,
          ...(repo ? [repo] : []),
        ),
    [client, props.workspaceCwd, props.gitCwd, props.gitSessionId],
  );
  return (
    <GitHubPrDetailViewContent
      {...props}
      listFiles={listFiles}
      decisionSupported={decisionSupported}
      renderDecisionConsole={(args) => <PrDecisionConsole {...args} />}
      readOnly={false}
    />
  );
}
