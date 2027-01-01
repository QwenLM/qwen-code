/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import { workspaceLabel } from '../utils/workspace';

export interface ActiveManagedToolContext {
  readonly workspaceId?: string;
  readonly workspaceLabel?: string;
  readonly workspacePath?: string;
  readonly executionLabel?: string;
  readonly sessionId?: string;
  readonly sessionTitle?: string;
}

export function formatDaemonWorkspaceSummary(
  workspaces: readonly DaemonWorkspaceCapability[],
  fallbackCwd?: string,
): string | undefined {
  if (workspaces.length === 1) {
    const only = workspaces[0]!;
    const label = workspaceLabel(only);
    return label && label !== only.cwd ? `${label} (${only.cwd})` : only.cwd;
  }
  if (workspaces.length > 1) {
    return workspaces
      .map((ws) => {
        const label = workspaceLabel(ws);
        return label && label !== ws.cwd ? `${label} (${ws.cwd})` : ws.cwd;
      })
      .join(', ');
  }
  return fallbackCwd;
}

export function WorkspaceToolScopeBanner({
  serviceLabel,
  serviceDetail,
  targetLabel,
  targetPath,
  notice,
  tone = 'neutral',
}: {
  serviceLabel: string;
  serviceDetail?: string;
  targetLabel?: string;
  targetPath?: string;
  notice?: string;
  tone?: 'neutral' | 'caution';
}) {
  const showPath = Boolean(targetPath && targetPath !== targetLabel);
  return (
    <div
      role="note"
      data-testid="workspace-tool-scope"
      className={
        tone === 'caution'
          ? 'flex flex-col gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-foreground'
          : 'flex flex-col gap-1.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground'
      }
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="inline-flex items-center rounded border border-border bg-background px-1.5 py-0.5 font-medium text-foreground">
          {serviceLabel}
        </span>
        {serviceDetail && (
          <span className="text-muted-foreground">{serviceDetail}</span>
        )}
        {targetLabel && (
          <span
            className="font-medium text-foreground break-words"
            data-testid="workspace-tool-scope-target"
          >
            {targetLabel}
          </span>
        )}
        {showPath && (
          <code
            className="font-mono text-muted-foreground break-all"
            data-testid="workspace-tool-scope-path"
          >
            {targetPath}
          </code>
        )}
      </div>
      {notice && (
        <p
          className="m-0 text-muted-foreground leading-relaxed"
          data-testid="workspace-tool-scope-notice"
        >
          {notice}
        </p>
      )}
    </div>
  );
}
