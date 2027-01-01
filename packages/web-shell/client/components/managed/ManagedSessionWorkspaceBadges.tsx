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
import {
  managedSessionDisplayLifecycleState,
  type ManagedAgentSessionSummary,
  type ManagedLifecycleDisplayInput,
} from './managed-agent-provider';

export interface ManagedSessionHeaderWorkspaceDisplay {
  readonly workspaceName?: string;
  readonly workspacePath?: string;
  readonly workspaceRemote: boolean;
  readonly location: ReactNode;
}

export function useManagedSessionHeaderWorkspaceDisplay({
  summary,
  lifecycleState,
  workspaceLabelMap,
  showManagedSessionHeader,
}: {
  readonly summary?: ManagedAgentSessionSummary;
  readonly lifecycleState?: ManagedLifecycleDisplayInput;
  readonly workspaceLabelMap: ReadonlyMap<string, string>;
  readonly showManagedSessionHeader: boolean;
}): ManagedSessionHeaderWorkspaceDisplay {
  const { t } = useI18n();
  const catalog = usePersonalWorkerCatalog();
  const workerCopy = useWorkerWorkspaceMessages();

  const ws = summary?.workspace;
  const wsMeta = catalog.getWorkspaceMeta(ws?.workspaceId);
  const catalogDisplayName = ws
    ? catalog.workspaces
        .find((item) => item.workspaceId === ws.workspaceId)
        ?.displayName?.trim()
    : undefined;
  const workspaceName = ws
    ? workspaceLabelMap.get(ws.workspaceId) ||
      catalogDisplayName ||
      ws.workspaceId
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
    const displayLifecycleState = managedSessionDisplayLifecycleState(
      summary,
      lifecycleState,
    );
    const lifecycleFailed =
      displayLifecycleState === 'close_failed' ||
      displayLifecycleState === 'delete_failed';
    const phaseLabel = `${t(`managed.phase.${summary.phase}`)}${
      displayLifecycleState
        ? ` · ${t(`managed.sessionState.${displayLifecycleState}`)}`
        : ''
    }`;
    const phaseBadge = (
      <Badge
        variant={lifecycleFailed ? 'destructive' : 'secondary'}
        className="min-w-0 max-w-full shrink"
        title={phaseLabel}
      >
        <span className="truncate">{phaseLabel}</span>
      </Badge>
    );
    const runtimeLabel =
      summary.phase !== 'created' &&
      (summary.runtimeState === 'starting' || summary.runtimeState === 'failed')
        ? `${t('managed.runtime')}: ${t(`managed.runtime.${summary.runtimeState}`)}`
        : undefined;
    const runtimeBadge = runtimeLabel ? (
      <Badge
        variant={summary.runtimeState === 'failed' ? 'destructive' : 'outline'}
        className="min-w-0 max-w-full shrink"
        title={runtimeLabel}
      >
        <span className="truncate">{runtimeLabel}</span>
      </Badge>
    ) : null;
    const hasWorkerContext =
      catalog.hasPersonalWorkerContext ||
      Boolean(wsMeta) ||
      [...workspaceLabelMap.keys()].some((id) =>
        isPersonalWorkerWorkspaceId(id),
      );
    const workerBadge =
      ws && (wsMeta || hasWorkerContext) ? (
        <PersonalWorkerWorkspaceBadge
          variant="header"
          withTooltip
          workspaceLabel={workspaceName ?? ws.workspaceId}
          meta={wsMeta}
          cwdRelative={ws.cwdRelative}
          className={wsMeta ? undefined : 'hidden sm:inline-flex'}
          data-testid="managed-session-workspace-badge"
        />
      ) : null;
    if (runtimeBadge || workerBadge) {
      location = (
        <span className="flex min-w-0 max-w-full items-center gap-1.5">
          {phaseBadge}
          {runtimeBadge}
          {workerBadge}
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
