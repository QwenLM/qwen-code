/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

export function worktreesFeature(
  projectFeaturesEnabled: boolean,
  workspaceFeatures: readonly string[] | undefined,
  connectionFeatures: readonly string[] | undefined,
  onOpenGitWorktrees: ((workspaceCwd: string) => void) | undefined,
): ((workspaceCwd: string) => void) | undefined {
  return projectFeaturesEnabled &&
    (workspaceFeatures?.includes('workspace_git_worktrees') ||
      connectionFeatures?.includes('workspace_git_worktrees'))
    ? onOpenGitWorktrees
    : undefined;
}

export function worktreesMenu(
  workspaceGitWorktrees: ((workspaceCwd: string) => void) | undefined,
  context: {
    workspace: { cwd: string; trusted: boolean; ssh?: unknown };
    realPath?: boolean;
    gitBranch?: string | null;
    gitStatus?: { detached?: boolean } | null;
    onMobileClose?: () => void;
  },
): { openWorktrees?: () => void } {
  const { workspace, realPath, gitBranch, gitStatus, onMobileClose } = context;
  if (
    !workspaceGitWorktrees ||
    !workspace.trusted ||
    !realPath ||
    workspace.ssh ||
    !(gitBranch || gitStatus?.detached)
  ) {
    return {};
  }
  return {
    openWorktrees: () => {
      onMobileClose?.();
      workspaceGitWorktrees(workspace.cwd);
    },
  };
}
