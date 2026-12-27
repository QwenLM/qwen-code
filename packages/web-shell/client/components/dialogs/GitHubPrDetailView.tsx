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
  type GitHubPrDetailViewProps,
} from './GitHubPrDetailViewContent';
import { PrDecisionConsole } from './PrDecisionConsole';

// Daemon-free detail content lives in the sibling content module so the
// Managed host can render it without the daemon SDK. This module is the Daemon
// container: it wires `useWorkspace` and the PR decision console.
export {
  GitHubPrDetailViewContent,
  type GitHubPrDetailViewProps,
  type PrDecisionConsoleRenderArgs,
} from './GitHubPrDetailViewContent';

/**
 * PR detail view for Daemon sessions. Loads files through the current Daemon
 * workspace and renders the decision console when the workspace advertises the
 * capability. Managed callers render `GitHubPrDetailViewContent` directly.
 */
export function GitHubPrDetailView(props: GitHubPrDetailViewProps) {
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
          undefined,
          undefined,
          ...(repo ? [repo] : []),
        ),
    [client, props.workspaceCwd],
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
