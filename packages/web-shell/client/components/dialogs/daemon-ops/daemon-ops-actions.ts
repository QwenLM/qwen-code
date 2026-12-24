/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonStatusReport,
  DaemonStatusReportSession,
} from '@qwen-code/sdk/daemon';
import type { ChannelRecoveryTarget } from './daemon-ops-model';

export interface DaemonOpsWorkspaceChannelClient {
  workspaceChannels?: () => Promise<{
    instances?: Record<
      string,
      {
        name?: string;
        startsWithServe?: boolean;
      }
    >;
  }>;
  restartWorkspaceChannel?: (name: string) => Promise<unknown>;
}

export interface DaemonOpsClient {
  cancel?: (
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ) => Promise<void>;
  closeSession?: (
    sessionId: string,
    clientId?: string,
    options?: { requireIdle?: boolean },
  ) => Promise<void>;
  daemonStatus?: (
    detail: 'full',
    options?: { includeMetrics?: boolean },
  ) => Promise<DaemonStatusReport>;
  capabilities?: () => Promise<{ sessionCloseRequireIdle?: boolean }>;
  workspaceByCwd?: (workspaceCwd: string) => DaemonOpsWorkspaceChannelClient;
}

export interface ChannelRestartOutcome {
  workspaceCwd: string;
  succeeded: string[];
  failed: Array<{ channel: string; error: string }>;
  noneConfigured: boolean;
}

export class ReleaseRunningSessionError extends Error {
  constructor() {
    super('running_session_cannot_release');
    this.name = 'ReleaseRunningSessionError';
  }
}

export function formatActionError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return String(error);
}

/**
 * Cancels an active turn on the owning live session runtime
 * (`POST /session/:id/cancel` is live-session-owner routed on the daemon).
 */
export async function cancelDiagnosticsSession(
  client: DaemonOpsClient,
  session: Pick<DaemonStatusReportSession, 'sessionId' | 'workspaceCwd'>,
): Promise<void> {
  if (typeof client.cancel !== 'function') {
    throw new Error('Daemon client does not support session cancellation');
  }
  await client.cancel(session.sessionId, undefined, { cancelReason: 'user' });
}

/**
 * Releases an idle loaded session from daemon memory (`DELETE /session/:id`
 * is live-session-owner routed) and invalidates only the owning workspace's
 * session catalog cache — never the primary workspace by default.
 */
export async function releaseDiagnosticsSession(
  client: DaemonOpsClient,
  session: Pick<
    DaemonStatusReportSession,
    | 'sessionId'
    | 'workspaceCwd'
    | 'hasActivePrompt'
    | 'pendingPromptCount'
    | 'hasRunningBackgroundTasks'
  >,
  options: {
    invalidateWorkspace?: (workspaceCwd: string) => void;
  } = {},
): Promise<void> {
  if (
    session.hasActivePrompt ||
    session.pendingPromptCount > 0 ||
    session.hasRunningBackgroundTasks
  ) {
    throw new ReleaseRunningSessionError();
  }
  if (typeof client.closeSession !== 'function') {
    throw new Error('Daemon client does not support releasing sessions');
  }
  if (
    typeof client.capabilities !== 'function' ||
    typeof client.daemonStatus !== 'function'
  ) {
    throw new ReleaseRunningSessionError();
  }
  try {
    const capabilities = await client.capabilities();
    if (capabilities?.sessionCloseRequireIdle !== true) {
      throw new ReleaseRunningSessionError();
    }
  } catch (error) {
    if (error instanceof ReleaseRunningSessionError) throw error;
    throw new ReleaseRunningSessionError();
  }
  let fresh: DaemonStatusReport;
  try {
    fresh = await client.daemonStatus('full', { includeMetrics: false });
  } catch {
    throw new ReleaseRunningSessionError();
  }
  const matches =
    fresh.full?.sessions.filter(
      (candidate) => candidate.sessionId === session.sessionId,
    ) ?? [];
  const current = matches.length === 1 ? matches[0] : undefined;
  if (
    !current ||
    (current.workspaceCwd ?? '') !== (session.workspaceCwd ?? '') ||
    current.hasActivePrompt ||
    current.pendingPromptCount > 0 ||
    current.hasRunningBackgroundTasks
  ) {
    throw new ReleaseRunningSessionError();
  }
  await client.closeSession(session.sessionId, undefined, {
    requireIdle: true,
  });
  const owningWorkspace = session.workspaceCwd?.trim();
  if (owningWorkspace) {
    options.invalidateWorkspace?.(owningWorkspace);
  }
}

function uniqueValidChannelNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === 'all' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Restarts target channel(s) strictly through `client.workspaceByCwd(target.workspaceCwd)`.
 * When the status payload omitted channel names, queries `workspaceChannels()`
 * on that exact workspace client to discover configured channels.
 */
export async function restartWorkspaceChannels(
  client: DaemonOpsClient,
  target: ChannelRecoveryTarget,
): Promise<ChannelRestartOutcome> {
  const workspaceCwd = target.workspaceCwd.trim();
  if (!workspaceCwd) {
    throw new Error('Channel restart requires a target workspace path');
  }
  if (typeof client.workspaceByCwd !== 'function') {
    throw new Error('Daemon client does not support workspace-scoped channels');
  }
  const wsClient = client.workspaceByCwd(workspaceCwd);
  if (typeof wsClient.restartWorkspaceChannel !== 'function') {
    throw new Error('Workspace client does not support channel restart');
  }

  let channelNames = uniqueValidChannelNames(target.channelNames);
  if (
    channelNames.length === 0 &&
    typeof wsClient.workspaceChannels === 'function'
  ) {
    const snapshot = await wsClient.workspaceChannels();
    const instances = snapshot?.instances ?? {};
    const list = Object.entries(instances)
      .map(([key, instance]) => ({
        name: (instance?.name ?? key).trim(),
        startsWithServe: instance?.startsWithServe === true,
      }))
      .filter((instance) => instance.name !== '');
    const preferred = list.filter((instance) => instance.startsWithServe);
    const chosen = preferred.length > 0 ? preferred : list;
    channelNames = uniqueValidChannelNames(chosen.map((item) => item.name));
  }

  if (channelNames.length === 0) {
    return {
      workspaceCwd,
      succeeded: [],
      failed: [],
      noneConfigured: true,
    };
  }

  const succeeded: string[] = [];
  const failed: Array<{ channel: string; error: string }> = [];
  for (const name of channelNames) {
    try {
      await wsClient.restartWorkspaceChannel(name);
      succeeded.push(name);
    } catch (error) {
      failed.push({ channel: name, error: formatActionError(error) });
    }
  }

  return {
    workspaceCwd,
    succeeded,
    failed,
    noneConfigured: false,
  };
}
