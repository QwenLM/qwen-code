/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReactNode } from 'react';
import { useI18n } from '../../i18n';
import { Badge } from '../ui/badge';
import { usePersonalWorkerCatalog } from './compute-nodes/PersonalWorkerCatalogProvider';
import { PersonalWorkerWorkspaceBadge } from './compute-nodes/PersonalWorkerWorkspaceBadge';
import {
  formatPersonalWorkerBadgeText,
  formatPersonalWorkerRemotePath,
  isPersonalWorkerWorkspaceId,
} from './compute-nodes/personal-worker-workspace-meta';
import { useWorkerWorkspaceMessages } from './compute-nodes/worker-workspace-messages';
import type { ManagedAgentSessionSummary } from './managed-agent-provider';

export interface ManagedSessionHeaderWorkspaceDisplay {
  readonly workspaceName?: string;
  readonly workspacePath?: string;
  readonly workspaceRemote: boolean;
  readonly location: ReactNode;
}

export function useManagedSessionHeaderWorkspaceDisplay({
  summary,
  workspaceLabelMap,
  showManagedSessionHeader,
}: {
  readonly summary?: ManagedAgentSessionSummary;
  readonly workspaceLabelMap: ReadonlyMap<string, string>;
  readonly showManagedSessionHeader: boolean;
}): ManagedSessionHeaderWorkspaceDisplay {
  const { t } = useI18n();
  const catalog = usePersonalWorkerCatalog();
  const workerCopy = useWorkerWorkspaceMessages();

  const ws = summary?.workspace;
  const wsMeta = catalog.getWorkspaceMeta(ws?.workspaceId);
  const workspaceName = ws
    ? (workspaceLabelMap.get(ws.workspaceId) ?? ws.workspaceId)
    : undefined;

  let workspacePath: string | undefined;
  if (ws) {
    if (wsMeta) {
      const hostLabel = formatPersonalWorkerBadgeText(wsMeta, workerCopy);
      const remotePath = formatPersonalWorkerRemotePath(
        wsMeta.canonicalRoot,
        ws.cwdRelative,
      );
      workspacePath = remotePath ? `${hostLabel} · ${remotePath}` : hostLabel;
    } else {
      workspacePath = ws.cwdRelative;
    }
  }

  let location: ReactNode;
  if (showManagedSessionHeader && summary) {
    const phaseLabel = `${t(`managed.phase.${summary.phase}`)}${
      summary.lifecycleStatus && summary.lifecycleStatus !== 'active'
        ? ` · ${t(`managed.sessionState.${summary.lifecycleStatus}`)}`
        : ''
    }`;
    const phaseBadge = (
      <Badge
        variant="secondary"
        className="min-w-0 max-w-full shrink"
        title={phaseLabel}
      >
        <span className="truncate">{phaseLabel}</span>
      </Badge>
    );
    const hasWorkerContext =
      catalog.hasPersonalWorkerContext ||
      Boolean(wsMeta) ||
      [...workspaceLabelMap.keys()].some((id) =>
        isPersonalWorkerWorkspaceId(id),
      );
    if (ws && (wsMeta || hasWorkerContext)) {
      location = (
        <span className="flex min-w-0 max-w-full items-center gap-1.5">
          {phaseBadge}
          <PersonalWorkerWorkspaceBadge
            variant="header"
            withTooltip
            workspaceLabel={workspaceName ?? ws.workspaceId}
            meta={wsMeta}
            cwdRelative={ws.cwdRelative}
            className={wsMeta ? undefined : 'hidden sm:inline-flex'}
            data-testid="managed-session-workspace-badge"
          />
        </span>
      );
    } else {
      location = phaseBadge;
    }
  }

  return {
    workspaceName,
    workspacePath,
    workspaceRemote: Boolean(wsMeta),
    location,
  };
}

export function ManagedStandaloneWorkspaceBinding({
  summary,
  workspaceLabelMap,
  className,
}: {
  readonly summary: ManagedAgentSessionSummary;
  readonly workspaceLabelMap: ReadonlyMap<string, string>;
  readonly className: string;
}) {
  const { t } = useI18n();
  const catalog = usePersonalWorkerCatalog();
  const workerCopy = useWorkerWorkspaceMessages();

  const ws = summary.workspace;
  if (!ws) return null;
  const wsMeta = catalog.getWorkspaceMeta(ws.workspaceId);
  const hasWorkerContext =
    catalog.hasPersonalWorkerContext ||
    Boolean(wsMeta) ||
    [...workspaceLabelMap.keys()].some((id) => isPersonalWorkerWorkspaceId(id));
  const remotePath = wsMeta
    ? formatPersonalWorkerRemotePath(wsMeta.canonicalRoot, ws.cwdRelative)
    : undefined;

  return (
    <div
      className={className}
      data-managed-workspace-binding
      data-workspace-execution={
        wsMeta ? 'remote-worker' : hasWorkerContext ? 'local' : undefined
      }
    >
      <p>
        {t('managed.workspaceBound')}: {ws.workspaceId}
      </p>
      <p>
        {t('managed.workspaceDirectory')}: {ws.cwdRelative}
      </p>
      {wsMeta && (
        <p data-testid="managed-standalone-worker-host">
          {workerCopy.standaloneRemoteHostLabel}:{' '}
          {formatPersonalWorkerBadgeText(wsMeta, workerCopy)}
        </p>
      )}
      {wsMeta && remotePath && (
        <p
          className="font-mono text-xs text-muted-foreground"
          data-testid="managed-standalone-worker-path"
        >
          {workerCopy.standaloneRemotePathLabel}: {remotePath}
        </p>
      )}
      {!wsMeta && hasWorkerContext && (
        <p data-testid="managed-standalone-worker-host">
          {workerCopy.executionLocationLabel}:{' '}
          {workerCopy.standaloneLocalHostLabel}
        </p>
      )}
      {!summary.capabilities.workspaceTurns && (
        <p className="text-muted-foreground">
          {t('managed.workspaceExecutionUnavailable')}
        </p>
      )}
    </div>
  );
}
