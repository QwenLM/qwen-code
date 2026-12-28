/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonWorkspaceCapability,
  DaemonWorkspaceGitStatus,
} from '@qwen-code/sdk/daemon';
import { FolderIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  disambiguateWorkspaceLabels,
  workspaceBasename,
  workspaceLabel,
} from '../../utils/workspace';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../ui/select';

export interface SwitchableWorktreesWorkspace {
  id: string;
  cwd: string;
  label: string;
  primary: boolean;
}

export interface ResolveDaemonStatusWorktreesWorkspaceCwdOptions {
  projectFeaturesAvailable: boolean;
  gitWorktreesSupported: boolean;
  gitDiffWorkspaceCwd?: string;
  workspaces?: readonly DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  activeWorkspaceCwd?: string;
  selectedWorkspaceGitStatus?: Pick<
    DaemonWorkspaceGitStatus,
    'workspaceCwd' | 'branch' | 'detached'
  >;
  fallbackWorkspaceCwd?: string;
}

function isAbsoluteWorkspacePath(cwd: string): boolean {
  return (
    cwd.startsWith('/') || cwd.startsWith('\\') || /^[a-zA-Z]:[\\/]/.test(cwd)
  );
}

function getEligibleWorktreesWorkspaces(
  workspaces: readonly DaemonWorkspaceCapability[] | undefined,
  lockedWorkspaceCwd?: string,
): DaemonWorkspaceCapability[] {
  const seen = new Set<string>();
  const eligible: DaemonWorkspaceCapability[] = [];
  for (const ws of workspaces ?? []) {
    if (ws.kind === 'live' || !ws.trusted || ws.ssh) continue;
    if (!isAbsoluteWorkspacePath(ws.cwd)) continue;
    if (lockedWorkspaceCwd && ws.cwd !== lockedWorkspaceCwd) continue;
    if (seen.has(ws.cwd)) continue;
    seen.add(ws.cwd);
    eligible.push(ws);
  }
  return eligible;
}

export function getSwitchableWorktreesWorkspaces(
  workspaces: readonly DaemonWorkspaceCapability[] | undefined,
  lockedWorkspaceCwd?: string,
): SwitchableWorktreesWorkspace[] {
  if (lockedWorkspaceCwd) return [];
  const eligible = getEligibleWorktreesWorkspaces(workspaces);
  return disambiguateWorkspaceLabels(
    eligible.map((ws) => ({
      id: ws.id,
      cwd: ws.cwd,
      primary: ws.primary,
      label: workspaceLabel(ws),
    })),
  );
}

export function resolveDaemonStatusWorktreesWorkspaceCwd({
  projectFeaturesAvailable,
  gitWorktreesSupported,
  gitDiffWorkspaceCwd,
  workspaces,
  lockedWorkspaceCwd,
  activeWorkspaceCwd,
  selectedWorkspaceGitStatus,
  fallbackWorkspaceCwd,
}: ResolveDaemonStatusWorktreesWorkspaceCwdOptions): string | undefined {
  if (!projectFeaturesAvailable || !gitWorktreesSupported) return undefined;
  const knownNonGitWorkspaceCwd =
    activeWorkspaceCwd &&
    selectedWorkspaceGitStatus?.workspaceCwd === activeWorkspaceCwd &&
    !(selectedWorkspaceGitStatus.branch || selectedWorkspaceGitStatus.detached)
      ? activeWorkspaceCwd
      : undefined;
  const eligible = getEligibleWorktreesWorkspaces(
    workspaces,
    lockedWorkspaceCwd,
  );
  const activeEligible =
    gitDiffWorkspaceCwd &&
    gitDiffWorkspaceCwd !== knownNonGitWorkspaceCwd &&
    (eligible.length === 0
      ? (workspaces?.length ?? 0) === 0 &&
        isAbsoluteWorkspacePath(gitDiffWorkspaceCwd) &&
        (!lockedWorkspaceCwd || gitDiffWorkspaceCwd === lockedWorkspaceCwd)
      : eligible.some((ws) => ws.cwd === gitDiffWorkspaceCwd))
      ? gitDiffWorkspaceCwd
      : undefined;
  if (activeEligible) return activeEligible;
  if (eligible.length > 0) {
    if (knownNonGitWorkspaceCwd) {
      const alternate = eligible.find(
        (ws) => ws.cwd !== knownNonGitWorkspaceCwd,
      );
      if (alternate) return alternate.cwd;
    }
    return eligible[0]!.cwd;
  }
  if ((workspaces?.length ?? 0) === 0) {
    const candidate =
      lockedWorkspaceCwd ?? gitDiffWorkspaceCwd ?? fallbackWorkspaceCwd;
    return candidate && isAbsoluteWorkspacePath(candidate)
      ? candidate
      : undefined;
  }
  return undefined;
}

export function GitWorktreesWorkspaceSwitcher({
  workspaces,
  value,
  onChange,
}: {
  workspaces: readonly SwitchableWorktreesWorkspace[];
  value: string;
  onChange: (workspaceCwd: string) => void;
}) {
  const { t } = useI18n();
  if (workspaces.length < 2) return null;

  const options = workspaces.some((ws) => ws.cwd === value)
    ? workspaces
    : [
        {
          id: value,
          cwd: value,
          label: workspaceBasename(value),
          primary: false,
        },
        ...workspaces,
      ];

  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger
        size="sm"
        className="h-7 max-w-[220px] min-w-0 gap-1.5 text-xs [@media(pointer:coarse)]:min-h-11"
        aria-label={t('sidebar.workspaceFilter')}
        data-web-shell-worktrees-workspace-switcher=""
      >
        <FolderIcon
          className="size-3.5 shrink-0 text-muted-foreground"
          aria-hidden="true"
        />
        <SelectValue />
      </SelectTrigger>
      <SelectContent
        position="popper"
        align="end"
        className="z-[calc(var(--web-shell-dialog-backdrop-z-index,50)+10)]"
      >
        {options.map((ws) => (
          <SelectItem key={ws.cwd} value={ws.cwd} title={ws.cwd}>
            {ws.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
