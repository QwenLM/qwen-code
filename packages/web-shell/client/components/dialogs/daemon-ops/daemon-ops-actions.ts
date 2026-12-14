/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonStatusReportSession } from '@qwen-code/sdk/daemon';
import type { ChannelRecoveryTarget } from './daemon-ops-model';

export interface DaemonOpsWorkspaceChannelClient {
  workspaceChannels?: () => Promise<{
    channels?: ReadonlyArray<{
      name: string;
      enabled?: boolean;
      startup?: string;
    }>;
  }>;
  restartWorkspaceChannel?: (name: string) => Promise<unknown>;
}

export interface DaemonOpsClient {
  cancel?: (
    sessionId: string,
    clientId?: string,
    options?: { cancelReason?: 'user' | 'interrupted' },
  ) => Promise<void>;
  closeSession?: (sessionId: string, clientId?: string) => Promise<void>;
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
    'sessionId' | 'workspaceCwd' | 'hasActivePrompt' | 'pendingPromptCount'
  >,
  options: {
    invalidateWorkspace?: (workspaceCwd: string) => void;
  } = {},
): Promise<void> {
  if (session.hasActivePrompt || session.pendingPromptCount > 0) {
    throw new ReleaseRunningSessionError();
  }
  if (typeof client.closeSession !== 'function') {
    throw new Error('Daemon client does not support releasing sessions');
  }
  await client.closeSession(session.sessionId);
  const owningWorkspace = session.workspaceCwd?.trim();
  if (owningWorkspace) {
    options.invalidateWorkspace?.(owningWorkspace);
  }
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

  let channelNames = [...target.channelNames];
  if (
    channelNames.length === 0 &&
    typeof wsClient.workspaceChannels === 'function'
  ) {
    const snapshot = await wsClient.workspaceChannels();
    const list = snapshot?.channels ?? [];
    const preferred = list.filter(
      (ch) => ch.startup === 'auto' || ch.enabled === true,
    );
    const chosen = preferred.length > 0 ? preferred : list;
    channelNames = chosen.map((ch) => ch.name).filter((name) => Boolean(name));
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
