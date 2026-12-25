/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useMemo } from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';

export function usePrimaryTreeEditingId(options: {
  liveView: boolean;
  selectedSessionSource: string | undefined;
  pinnedSessions: readonly DaemonSessionSummary[];
  editingSessionIdentity: string | null;
  pinnedExpanded: boolean;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  editingRecent: boolean;
  editingSession: DaemonSessionSummary | null;
  primaryWorkspaceCwd: string | undefined;
}) {
  const {
    liveView,
    selectedSessionSource,
    pinnedSessions,
    editingSessionIdentity,
    pinnedExpanded,
    getIdentityForSession,
    editingRecent,
    editingSession,
    primaryWorkspaceCwd,
  } = options;
  // The Pinned section is not rendered in Live or Channels; a host check
  // that ignored that would let an off-screen Pinned row disable the reveal
  // guard for a row that is actually truncated.
  const pinnedSectionVisible = useMemo(
    () =>
      !liveView &&
      selectedSessionSource !== 'channel' &&
      pinnedSessions.length > 0,
    [liveView, pinnedSessions, selectedSessionSource],
  );
  // When the Pinned section hosts the editor, the row is already mounted
  // there and a catalog's copy is `renameFormDisabled`; expanding that
  // catalog would only add rows nobody is editing. Shared with the
  // WorkspaceSection prop below so both reveal paths use one rule.
  const pinnedSectionHostsEditing = useMemo(
    () =>
      pinnedSectionVisible &&
      editingSessionIdentity !== null &&
      pinnedExpanded &&
      pinnedSessions.some(
        (session) => getIdentityForSession(session) === editingSessionIdentity,
      ),
    [
      editingSessionIdentity,
      getIdentityForSession,
      pinnedExpanded,
      pinnedSectionVisible,
      pinnedSessions,
    ],
  );
  const primaryCwd = primaryWorkspaceCwd || undefined;
  const editingSessionCwd = editingSession
    ? editingSession.workspaceCwd || primaryCwd
    : undefined;
  const editingSessionIdForPrimaryTree =
    pinnedSectionHostsEditing ||
    editingRecent ||
    (editingSession !== null && editingSessionCwd !== primaryCwd)
      ? undefined
      : editingSession?.sessionId;
  const editingSessionIdForSections =
    pinnedSectionHostsEditing ||
    editingRecent ||
    editingSessionCwd === undefined
      ? undefined
      : editingSession?.sessionId;
  const editingSessionWorkspaceCwdForSections =
    pinnedSectionHostsEditing || editingRecent ? undefined : editingSessionCwd;
  return {
    pinnedSectionVisible,
    pinnedSectionHostsEditing,
    editingSessionIdForPrimaryTree,
    editingSessionIdForSections,
    editingSessionWorkspaceCwdForSections,
  };
}
