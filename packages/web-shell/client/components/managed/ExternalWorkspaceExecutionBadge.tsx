import React, { type ReactNode } from 'react';
import { cn } from '../../lib/utils';
import { badgeVariants } from '../ui/badge';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';
import { getComputeNodesMessages } from './compute-nodes/compute-nodes-messages';

export interface ExternalWorkspaceExecutionBadgeProps {
  readonly summary: ManagedAgentSessionSummary | undefined;
  readonly language: Parameters<typeof getComputeNodesMessages>[0];
  readonly compact?: boolean;
  readonly filePreview?: boolean;
}

export const ExternalWorkspaceExecutionBadge = React.forwardRef<
  HTMLSpanElement,
  ExternalWorkspaceExecutionBadgeProps
>(function ExternalWorkspaceExecutionBadge(
  { summary, language, compact = false, filePreview = false },
  ref,
) {
  if (summary?.workspace?.filesSupported !== false) {
    return null;
  }
  const copy = getComputeNodesMessages(language);
  const mode =
    summary.capabilities.foregroundShell === true
      ? 'external-shell'
      : summary.capabilities.foregroundShell === false
        ? 'external-shell-disabled'
        : 'external-files';
  const label =
    mode === 'external-shell'
      ? copy.sessionModeExternalShell
      : mode === 'external-shell-disabled'
        ? copy.sessionModeExternalShellDisabled
        : copy.sessionModeExternalFiles;
  const agentTooltip =
    mode === 'external-shell'
      ? copy.sessionModeExternalShellTooltip
      : mode === 'external-shell-disabled'
        ? copy.sessionModeExternalShellDisabledReason
        : copy.sessionModeExternalFilesTooltip;
  const userControlsTooltip = copy.sessionModeExternalUserControls({
    filePreview,
    terminal: summary.capabilities.terminal === true,
    userShell: summary.capabilities.userShell === true,
  });
  const separator = language === 'zh-CN' || language === 'zh-TW' ? '' : ' ';
  const tooltip = `${agentTooltip}${separator}${userControlsTooltip}`;
  const variant =
    mode === 'external-shell'
      ? 'secondary'
      : mode === 'external-shell-disabled'
        ? 'destructive'
        : 'outline';
  return (
    <span
      ref={ref}
      className={cn(
        badgeVariants({ variant }),
        compact && 'min-w-0 max-w-full shrink',
      )}
      title={tooltip}
      data-managed-session-execution-mode={mode}
    >
      {compact ? <span className="truncate">{label}</span> : label}
    </span>
  );
});

export function buildManagedSessionHeaderLocation(params: {
  readonly summary: ManagedAgentSessionSummary;
  readonly language: Parameters<typeof getComputeNodesMessages>[0];
  readonly baseLocation: ReactNode;
  readonly filePreview: boolean;
}): ReactNode {
  const { summary, language, baseLocation } = params;
  const hasExternalBadge = summary.workspace?.filesSupported === false;
  const externalBadge = hasExternalBadge ? (
    <ExternalWorkspaceExecutionBadge
      summary={summary}
      language={language}
      filePreview={params.filePreview}
      compact
    />
  ) : null;
  if (!externalBadge) {
    return baseLocation;
  }
  if (!baseLocation) {
    return externalBadge;
  }
  return (
    <span className="flex min-w-0 max-w-full items-center gap-1.5">
      {baseLocation}
      {externalBadge}
    </span>
  );
}
