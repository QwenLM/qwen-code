/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { SessionPrWorkspaceScope } from './session-pr-refresh';

export type ParentWorkspaceScopeKind = SessionPrWorkspaceScope['kind'];

const NAVIGABLE_KNOWN_SCOPE_KINDS: Record<
  Exclude<ParentWorkspaceScopeKind, 'unknown'>,
  boolean
> = {
  primary: true,
  locked: true,
  restricted: true,
  untrusted: false,
};

/**
 * Parent navigation must agree across the chat header and the details
 * surfaces: both resolve the parent's workspace with
 * `resolveSessionPrWorkspaceScope` and gate it here — only a known, trusted
 * workspace is navigable, and a locked sidebar may not link out to another
 * workspace. An `unknown` scope means the cwd is absent from the advertised
 * catalog, so it is only navigable when it is the workspace the session
 * already runs in (the catalog-less primary case).
 */
export function canOpenParentWorkspace(options: {
  kind: ParentWorkspaceScopeKind;
  targetCwd: string | undefined;
  lockedWorkspaceCwd: string | undefined;
  currentWorkspaceCwd: string | undefined;
}): boolean {
  const { kind, targetCwd, lockedWorkspaceCwd, currentWorkspaceCwd } = options;
  if (!targetCwd) return false;
  if (lockedWorkspaceCwd && targetCwd !== lockedWorkspaceCwd) return false;
  if (kind === 'unknown') return targetCwd === currentWorkspaceCwd;
  return NAVIGABLE_KNOWN_SCOPE_KINDS[kind];
}
