/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { DaemonWorkspaceCapability } from '@qwen-code/sdk/daemon';
import {
  resolveParentNavigationWorkspaceFacts,
  type ParentNavigationContext,
} from './components/sidebar/SessionTreeControls';
import { canOpenParentWorkspace } from './components/sidebar/parent-workspace-gate';
import { resolveSessionPrWorkspaceScope } from './components/sidebar/session-pr-refresh';
import {
  isDaemonLinkCallerParent,
  isSenderLineageResolved,
} from './senderGuards';

/**
 * The sender pill uses the header parent link's workspace scope and trust
 * rules: a sender in an untrusted workspace, a locked-away workspace, or a
 * foreign daemon path that is absent from the catalog (daemon-link) stays a
 * static label.
 */
interface SenderNavigationHost {
  currentSessionId?: string;
  currentSessionSummary?: {
    sessionId?: string;
    workspaceCwd?: string;
    parentSessionId?: string;
  };
  /** Host-resolved parent lineage with a catalog fallback, so the
   * daemon-link guard still applies before the live summary loads. */
  currentParentSessionId?: string;
  /** True once either the live summary or catalog resolved the viewer's
   * session, including a root session with no parent. */
  currentLineageResolved?: boolean;
  currentWorkspaceCwd?: string;
  workspaces?: readonly DaemonWorkspaceCapability[];
  workspace?: ParentNavigationContext;
  connection?: ParentNavigationContext & { sessionId?: string };
  lockedWorkspaceCwd?: string;
}

export function createSenderNavigationGate(
  currentSessionSummary: SenderNavigationHost['currentSessionSummary'],
  workspaces: SenderNavigationHost['workspaces'],
  workspace: SenderNavigationHost['workspace'],
  connection: SenderNavigationHost['connection'],
  lockedWorkspaceCwd: SenderNavigationHost['lockedWorkspaceCwd'],
): (
  request: { workspaceCwd?: string; sessionId?: string },
  currentParentSessionId?: string,
  currentLineageResolved?: boolean,
) => boolean {
  return (request, currentParentSessionId, currentLineageResolved) =>
    canOpenSenderSession({
      currentSessionSummary,
      workspaces,
      workspace,
      connection,
      lockedWorkspaceCwd,
      currentParentSessionId,
      currentLineageResolved,
      targetWorkspaceCwd: request.workspaceCwd,
      targetSessionId: request.sessionId,
    });
}

export function canOpenSenderSession(
  options: SenderNavigationHost & {
    targetWorkspaceCwd: string | undefined;
    targetSessionId?: string;
  },
): boolean {
  const targetCwd = options.targetWorkspaceCwd?.trim();
  if (!targetCwd) return false;
  const { workspaceCatalogAdvertised, primaryWorkspaceCwd } =
    resolveParentNavigationWorkspaceFacts({
      workspaces: options.workspaces,
      workspace: options.workspace,
      connection: options.connection,
    });
  const currentSessionId =
    options.currentSessionId ?? options.connection?.sessionId;
  const matchingSummary =
    options.currentSessionSummary?.sessionId === currentSessionId
      ? options.currentSessionSummary
      : undefined;
  // Fail closed until the current session's lineage resolves so a daemon-link
  // caller cannot pass as a local sender on a colliding workspace path.
  if (
    !isSenderLineageResolved({
      matchingSummary,
      currentParentSessionId: options.currentParentSessionId,
      currentLineageResolved: options.currentLineageResolved,
    })
  ) {
    return false;
  }
  const parentSessionId =
    options.currentParentSessionId ?? matchingSummary?.parentSessionId;
  if (isDaemonLinkCallerParent(parentSessionId, options.targetSessionId)) {
    return false;
  }
  const currentWorkspaceCwd = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd:
      matchingSummary?.workspaceCwd ??
      options.currentWorkspaceCwd ??
      options.connection?.workspaceCwd,
    workspaces: options.workspaces,
    workspaceCatalogAdvertised,
    primaryWorkspaceCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
    allowImplicitPrimaryFallback: true,
  }).cwd;
  const scope = resolveSessionPrWorkspaceScope({
    sessionWorkspaceCwd: targetCwd,
    workspaces: options.workspaces,
    workspaceCatalogAdvertised,
    primaryWorkspaceCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
    allowImplicitPrimaryFallback: true,
  });
  return canOpenParentWorkspace({
    kind: scope.kind,
    targetCwd,
    lockedWorkspaceCwd: options.lockedWorkspaceCwd,
    currentWorkspaceCwd,
  });
}
