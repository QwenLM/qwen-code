/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceGitStatus } from '@qwen-code/sdk/daemon';
import { useEffect, useState, type ReactElement } from 'react';
import { WorkspaceDetailsTooltip } from '../sidebar/WorkspaceDetailsTooltip';
import type { WorkspaceOverviewSnapshot } from '../sidebar/workspaceOverviewModel';
import type { PersonalWorkerWorkspaceMeta } from './compute-nodes/personal-worker-workspace-meta';
import type { WorkerGatewayClient } from './compute-nodes/worker-gateway-client';
import {
  isManagedSessionRunning,
  type ManagedAgentProvider,
  type ManagedAgentSessionSummary,
} from './managed-agent-provider';
import { normalizeGitCwd } from './managed-workspace-git';
import { ManagedWorkspaceDiscovery } from './ManagedWorkspaceDiscovery';

export function ManagedWorkspaceDetails({
  provider,
  bindingKey,
  clientId,
  workspaceId,
  label,
  cwdRelative,
  worker,
  readWorkerGit,
  onOpenGit,
  onOpenExtensions,
  sessions,
  truncated,
  children,
}: {
  provider?: ManagedAgentProvider;
  bindingKey: string;
  clientId: string;
  workspaceId: string;
  label: string;
  cwdRelative: string;
  worker?: PersonalWorkerWorkspaceMeta;
  readWorkerGit?: WorkerGatewayClient['readWorkspaceGit'];
  onOpenGit?: (trigger: HTMLButtonElement | null) => void;
  onOpenExtensions?: () => void;
  sessions: ManagedAgentSessionSummary[];
  truncated: boolean;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<DaemonWorkspaceGitStatus>();
  const [overview, setOverview] = useState<WorkspaceOverviewSnapshot>();
  const remote = Boolean(worker);
  useEffect(() => {
    if (!open || !provider) return;
    const abort = new AbortController();
    const { signal } = abort;
    const loadGit = async () => {
      if (remote) {
        const result = await readWorkerGit?.(workspaceId, 'status', signal);
        if (result && !signal.aborted)
          setStatus({ v: 1, workspaceCwd: workspaceId, branch: result.branch });
        return;
      }
      const git = provider.gitDiscovery ?? provider.workspaceGit;
      if (!git) return;
      const scope = { workspaceId, cwdRelative: normalizeGitCwd(cwdRelative) };
      await provider.gitDiscovery?.capabilities(scope, signal);
      if (signal.aborted) return;
      const result = await git.readWorkspaceGit(
        { ...scope, operation: 'status' },
        signal,
      );
      if (!signal.aborted && result.operation === 'status') {
        setStatus({ ...result.data, workspaceCwd: scope.cwdRelative });
      }
    };
    const loadExtensions = async () => {
      if (remote || !provider.extensions) return;
      const catalog = await provider.extensions.list(workspaceId, {
        clientId,
        signal,
      });
      if (!signal.aborted && catalog.supported) {
        setOverview((previous) => ({
          ...previous,
          fetchedAt: Date.now(),
          extensions: { total: catalog.extensions.length },
        }));
      }
    };
    const loadChannels = async () => {
      if (remote || !provider.status) return;
      const summary = await provider.status.getSummary(
        { workspaceId },
        { clientId, signal },
      );
      if (
        signal.aborted ||
        summary.channelsIncomplete ||
        summary.workspaces.length !== 1 ||
        summary.workspaces[0].workspaceId !== workspaceId ||
        !summary.channels.every(
          (c) => c.channelId && c.workspaceId === workspaceId,
        )
      )
        return;
      setOverview((previous) => ({
        ...previous,
        fetchedAt: Date.now(),
        channels: { configured: summary.channels.length },
      }));
    };
    void Promise.allSettled([loadGit(), loadExtensions(), loadChannels()]);
    return () => {
      abort.abort();
      setStatus(undefined);
      setOverview(undefined);
    };
  }, [
    open,
    bindingKey,
    provider,
    clientId,
    workspaceId,
    cwdRelative,
    remote,
    readWorkerGit,
  ]);

  const workspaceSessions = open
    ? sessions.filter((s) => s.workspace?.workspaceId === workspaceId)
    : [];
  return (
    <WorkspaceDetailsTooltip
      label={label}
      cwd={worker?.canonicalRoot ?? cwdRelative}
      branch={status?.branch}
      gitStatus={status}
      sessions={{
        total: workspaceSessions.length,
        running: workspaceSessions.filter((s) =>
          isManagedSessionRunning(s.phase),
        ).length,
        attention: workspaceSessions.filter(
          (s) => s.pendingApproval || s.pendingQuestion,
        ).length,
        truncated,
      }}
      overview={overview}
      items={['extensions', 'channels']}
      additionalRows={
        !remote && provider?.workspaceDiscovery ? (
          <ManagedWorkspaceDiscovery
            key={JSON.stringify([
              provider.storageKey,
              clientId,
              bindingKey,
              workspaceId,
              cwdRelative,
            ])}
            discovery={provider.workspaceDiscovery}
            workspaceId={workspaceId}
            cwdRelative={cwdRelative}
          />
        ) : undefined
      }
      onOpenGit={onOpenGit}
      manageableItems={new Set(['extensions'] as const)}
      onOpenOverviewItem={onOpenExtensions}
      onOpenChange={setOpen}
    >
      {children}
    </WorkspaceDetailsTooltip>
  );
}
