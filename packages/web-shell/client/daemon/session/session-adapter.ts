/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DaemonSessionClient,
  type CreateSessionRequest,
  type CreateStandaloneSessionOptions,
  type DaemonClient,
  type DaemonClientOptions,
  type PromptRequest,
  type RestoreSessionRequest,
  type RestoreStandaloneSessionRequest,
} from '@qwen-code/sdk/daemon';

/**
 * Standalone session integration for an embedded WebShell.
 *
 * The client returned by `createClient` supplies capabilities and branding.
 * Custom subscriptions should call `opts.onEventStreamReady?.()` once ready
 * to deliver session events so the first prompt can be submitted on an idle stream.
 *
 * The host supplies admitted user messages through live events and restored
 * history. WebShell records local submission failures for recovery.
 * Continuations and other actions use the returned session client directly.
 */
export interface WebShellSessionAdapter {
  readonly supportsWorkspace?: false;
  createClient(
    options: DaemonClientOptions,
    Client: typeof DaemonClient,
  ): DaemonClient;
  /** Apply and verify any startup configuration before returning the client. */
  create(
    client: DaemonClient,
    options: CreateStandaloneSessionOptions,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  load(
    client: DaemonClient,
    sessionId: string,
    options: RestoreStandaloneSessionRequest,
    clientId: string | undefined,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
  /** Return the admitted prompt ID. Settle `completion` after the final transcript events or on stream failure. */
  submitPrompt(
    session: DaemonSessionClient,
    request: PromptRequest,
    signal?: AbortSignal,
  ): Promise<{ promptId: string; completion: Promise<void> }>;
}

/** Opt in to workspace sessions without widening standalone hosts' SDK options. */
export interface WebShellWorkspaceSessionAdapter
  extends Pick<WebShellSessionAdapter, 'createClient' | 'submitPrompt'> {
  readonly supportsWorkspace: true;
  create(
    client: DaemonClient,
    options:
      | (CreateStandaloneSessionOptions & { workspaceCwd?: undefined })
      | (CreateSessionRequest & { workspaceCwd: string }),
    SessionClient: typeof DaemonSessionClient,
    clientId?: string,
  ): Promise<DaemonSessionClient>;
  load(
    client: DaemonClient,
    sessionId: string,
    options:
      | (RestoreStandaloneSessionRequest & { workspaceCwd?: undefined })
      | (RestoreSessionRequest & { workspaceCwd: string; resume?: boolean }),
    clientId: string | undefined,
    SessionClient: typeof DaemonSessionClient,
  ): Promise<DaemonSessionClient>;
}

export type SessionAdapter =
  | WebShellSessionAdapter
  | WebShellWorkspaceSessionAdapter;

export class AdapterSessionMismatch extends Error {}

export async function loadDetachedSession({
  client,
  sessionId,
  clientId,
  workspaceCwd,
  request,
  adapter,
  adapterOwnedSessions,
  summaryReplay,
}: {
  client: DaemonClient;
  sessionId: string;
  clientId: string;
  workspaceCwd: string;
  request: RestoreSessionRequest;
  adapter?: SessionAdapter;
  adapterOwnedSessions: WeakSet<DaemonSessionClient>;
  summaryReplay: boolean;
}): Promise<DaemonSessionClient> {
  const options = {
    ...request,
    workspaceCwd,
    ...(summaryReplay
      ? {
          liveReplayMode: 'summary' as const,
          compactedReplayMode: 'summary' as const,
        }
      : {}),
  };
  if (!adapter?.supportsWorkspace) {
    return DaemonSessionClient.load(client, sessionId, options, clientId);
  }

  const session = await adapter.load(
    client,
    sessionId,
    options,
    clientId,
    DaemonSessionClient,
  );
  requireWorkspaceSession(session, workspaceCwd, sessionId);
  try {
    await session.hydrateReplaySnapshot();
  } catch (error) {
    void session.detach().catch(() => {});
    throw error;
  }
  adapterOwnedSessions.add(session);
  return session;
}

export function requireWorkspaceSession(
  owner: DaemonSessionClient,
  workspaceCwd: string,
  sessionId?: string,
): void {
  if (
    owner.restoreStrategy.kind === 'workspace' &&
    owner.workspaceCwd === workspaceCwd &&
    (sessionId === undefined || owner.sessionId === sessionId)
  ) {
    return;
  }
  void owner.detach().catch(() => {});
  throw new AdapterSessionMismatch(
    'The adapter returned a different session or workspace',
  );
}
