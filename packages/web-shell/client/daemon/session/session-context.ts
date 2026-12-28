/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  DaemonCapabilities,
  DaemonWorkspaceCapability,
  DaemonSessionClient,
  DaemonStandaloneSession,
} from '@qwen-code/sdk/daemon';
import type {
  DaemonProductSessionContext,
  DaemonStandaloneConnectionState,
} from './types.js';

function normalizeWorkspaceCwd(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

export function resolveProviderSessionContext(
  sessionContext: DaemonProductSessionContext | undefined,
  workspaceCwd: string | undefined,
  inheritedWorkspaceCwd: string | undefined,
): DaemonProductSessionContext | undefined {
  if (!sessionContext) {
    const cwd = workspaceCwd ?? inheritedWorkspaceCwd;
    return cwd ? { kind: 'workspace', cwd } : undefined;
  }
  if (sessionContext.kind === 'workspace') {
    if (!sessionContext.cwd) {
      throw new Error('Workspace session context requires a cwd');
    }
    if (
      workspaceCwd !== undefined &&
      normalizeWorkspaceCwd(workspaceCwd) !==
        normalizeWorkspaceCwd(sessionContext.cwd)
    ) {
      throw new Error('sessionContext.cwd conflicts with workspaceCwd');
    }
    return sessionContext;
  }
  if (workspaceCwd !== undefined) {
    throw new Error(
      `${sessionContext.kind} session context cannot include workspaceCwd`,
    );
  }
  return sessionContext;
}

/**
 * The session context a draft inherits from its connection: the pending
 * pick wins, and a live session always inherits its own context. A
 * session-less draft does not inherit the leftover workspace context of a
 * terminated session: it starts in the workspace the picker displays (the
 * pending selection, else the primary), so the displayed and the created
 * workspace can never disagree (#16992). Non-workspace contexts (standalone,
 * Live) name the draft's own mode and are inherited as before.
 */
export function resolveDraftSessionContext(
  pending: DaemonProductSessionContext | undefined,
  current: DaemonProductSessionContext | undefined,
  sessionId: string | undefined,
): DaemonProductSessionContext | undefined {
  if (pending) return pending;
  return sessionId || current?.kind !== 'workspace' ? current : undefined;
}

// Keep creation and catalog registration on the workspace shown by the
// picker. Only an explicit workspace context can inherit a connected cwd
// that is no longer listed. An explicitly untrusted entry still wins.
export function resolveCreationWorkspaceCwd({
  context,
  workspaces,
  selected,
  locked,
  connected,
  capabilities,
}: {
  context: DaemonProductSessionContext | undefined;
  workspaces: readonly DaemonWorkspaceCapability[];
  selected: string | undefined;
  locked: string | undefined;
  connected: string | undefined;
  capabilities: DaemonCapabilities | null | undefined;
}): string | undefined {
  if (context?.kind === 'standalone') return undefined;
  if (context?.kind === 'workspace') {
    const entry = workspaces.find((item) => item.cwd === context.cwd);
    if (
      !context.cwd ||
      entry?.trusted === false ||
      (!entry && connected !== context.cwd)
    ) {
      throw new Error('The selected workspace is unavailable or untrusted');
    }
    return context.cwd;
  }
  // With no selection the picker shows the primary even while trust is
  // settling. A legacy daemon without a catalog exposes only its own cwd.
  return (
    workspaces.find((item) => item.cwd === locked)?.cwd ??
    (selected
      ? workspaces.find(
          (item) => item.cwd === selected && item.trusted !== false,
        )?.cwd
      : undefined) ??
    workspaces.find((item) => item.primary && item.trusted !== false)?.cwd ??
    (capabilities?.workspaces === undefined
      ? capabilities?.workspaceCwd
      : workspaces.find((item) => item.primary)?.cwd)
  );
}

export function resolveActionSessionContext(
  sessionContext: DaemonProductSessionContext | undefined,
  workspaceCwd: string | undefined,
  fallback: DaemonProductSessionContext | undefined,
): DaemonProductSessionContext | undefined {
  return (
    resolveProviderSessionContext(
      sessionContext,
      workspaceCwd,
      sessionContext || workspaceCwd
        ? undefined
        : fallback?.kind === 'workspace'
          ? fallback.cwd
          : undefined,
    ) ?? fallback
  );
}

/**
 * The Live workspace is the daemon's own, and it announces it by tagging that
 * entry `kind: 'live'` — a tag no daemon old enough to lack Live session
 * routing has ever sent. That tag is therefore the whole precondition.
 *
 * It deliberately does not ask for `multi_workspace_sessions`. That feature
 * counts *user* workspaces (`listEntries()` drops the Live entry as internal),
 * so a daemon serving a single project withholds it while still advertising
 * the Live workspace in the very same payload — and a Live session could not
 * be opened at all. The checks below are what actually keep this safe.
 */
export function resolveLiveSessionWorkspaceCwd(
  capabilities: DaemonCapabilities | undefined,
): string {
  const workspaces = Array.isArray(capabilities?.workspaces)
    ? capabilities.workspaces
    : [];
  const liveWorkspaces = workspaces.filter(
    (workspace) => workspace.kind === 'live',
  );
  if (liveWorkspaces.length !== 1) {
    throw new Error(
      liveWorkspaces.length === 0
        ? 'Daemon does not advertise a Live session runtime'
        : 'Daemon advertises multiple Live session runtimes',
    );
  }
  const workspace = liveWorkspaces[0]!;
  if (
    workspace.trusted !== true ||
    workspace.primary !== false ||
    typeof workspace.id !== 'string' ||
    workspace.id.length === 0 ||
    typeof workspace.cwd !== 'string' ||
    workspace.cwd.length === 0
  ) {
    throw new Error('Daemon Live session runtime is not uniquely trusted');
  }
  const normalizedWorkspaceCwd = normalizeWorkspaceCwd(workspace.cwd);
  if (
    workspaces.filter((entry) => entry.id === workspace.id).length !== 1 ||
    workspaces.filter(
      (entry) =>
        typeof entry.cwd === 'string' &&
        entry.cwd.length > 0 &&
        normalizeWorkspaceCwd(entry.cwd) === normalizedWorkspaceCwd,
    ).length !== 1
  ) {
    throw new Error('Daemon Live session runtime is not uniquely trusted');
  }
  return workspace.cwd;
}

export function sessionContextKey(
  context: DaemonProductSessionContext | undefined,
): string {
  return context?.kind === 'workspace'
    ? `workspace:${normalizeWorkspaceCwd(context.cwd)}`
    : (context?.kind ?? 'legacy');
}

export function restoreSessionContextMatches(
  requested: DaemonProductSessionContext | undefined,
  active: DaemonProductSessionContext | undefined,
): boolean {
  if (requested === undefined) {
    return active === undefined || active.kind === 'workspace';
  }
  return sessionContextKey(requested) === sessionContextKey(active);
}

function getDaemonErrorBody(
  error: unknown,
): Record<string, unknown> | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !('body' in error) ||
    typeof error.body !== 'object' ||
    error.body === null ||
    Array.isArray(error.body)
  ) {
    return undefined;
  }
  return error.body as Record<string, unknown>;
}

export function getDaemonErrorCode(error: unknown): string | undefined {
  const code = getDaemonErrorBody(error)?.['code'];
  return typeof code === 'string' ? code : undefined;
}

export function isSessionWriterBlockedCode(code: string | undefined): boolean {
  return (
    code === 'session_writer_conflict' ||
    code === 'session_writer_unavailable' ||
    code === 'session_writer_lost' ||
    code === 'session_transcript_changed'
  );
}

export function isDaemonErrorExplicitlyNonRetryable(error: unknown): boolean {
  return getDaemonErrorBody(error)?.['retryable'] === false;
}

export function getStandaloneConnectionState(
  session: DaemonSessionClient['session'] | undefined,
): DaemonStandaloneConnectionState | undefined {
  if (!isStandaloneDaemonSession(session)) return undefined;
  const standalone = session as Partial<DaemonStandaloneSession>;
  if (
    standalone.projectlessOutputDirectory === undefined ||
    standalone.workingDirectory === undefined
  ) {
    return undefined;
  }
  return {
    projectlessOutputDirectory: standalone.projectlessOutputDirectory,
    workingDirectory: standalone.workingDirectory,
  };
}

export function isStandaloneDaemonSession(
  session: DaemonSessionClient['session'] | undefined,
): boolean {
  if (!session) return false;
  const standalone = session as Partial<DaemonStandaloneSession>;
  return (
    standalone.sourceType === 'standalone' &&
    standalone.context?.kind === 'standalone'
  );
}

export function daemonClientSessionContext(
  client: DaemonSessionClient | undefined,
): DaemonProductSessionContext | undefined {
  if (!client) return undefined;
  if (isStandaloneDaemonSession(client.session)) {
    return { kind: 'standalone' };
  }
  const cwd = client.workspaceCwd;
  return cwd ? { kind: 'workspace', cwd } : undefined;
}
