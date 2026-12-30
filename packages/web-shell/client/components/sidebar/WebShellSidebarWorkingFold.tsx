/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import {
  readFoldWorkingSessions,
  writeFoldWorkingSessions,
} from './session-display-options';
import {
  WorkspaceLoadMoreFooter,
  type WorkspaceLoadMoreFooterProps,
} from './WorkspaceLoadMoreFooter';
import {
  WorkingSessionsFold,
  useWorkingSectionExpanded,
} from './WorkingSessionsFold';
import { partitionWorkingSessions } from './working-fold';
import styles from './WebShellSidebar.module.css';

export interface PrimaryWorkingTreeSection {
  rows: readonly { session: DaemonSessionSummary }[];
  rootCount: number;
  focusedRootIndex?: number;
  renderNodes: (limit: number) => ReactNode;
}

export type PrimaryWorkingPartitionMode = 'filtered' | 'scoped';

export interface UseSidebarWorkingFoldParams {
  primaryWorkspaceExpansionId: string;
  filteredSessions: readonly DaemonSessionSummary[];
  sourceScopedSessions: readonly DaemonSessionSummary[];
  primaryPagedSessions: WorkspaceLoadMoreFooterProps['pages'];
  onExpandVisible: Dispatch<SetStateAction<number>>;
  selectionMode: boolean;
  isCurrentSession: (session: DaemonSessionSummary) => boolean;
  isSessionUnread: (session: DaemonSessionSummary) => boolean;
  isPinnedSectionMember: (session: DaemonSessionSummary) => boolean;
  editingSessionIdentity: string | null;
  editingRecent?: boolean;
  getIdentityForSession: (session: DaemonSessionSummary) => string;
  connection: {
    sessionContext?: { kind?: string } | null;
    sessionId?: string | null;
  };
}

export function useSidebarWorkingFold({
  primaryWorkspaceExpansionId,
  filteredSessions,
  sourceScopedSessions,
  primaryPagedSessions,
  onExpandVisible,
  selectionMode,
  isCurrentSession,
  isSessionUnread,
  isPinnedSectionMember,
  editingSessionIdentity,
  editingRecent = false,
  getIdentityForSession,
  connection,
}: UseSidebarWorkingFoldParams) {
  const [foldWorking, setFoldWorking] = useState(readFoldWorkingSessions);
  const changeFoldWorking = useCallback((next: boolean) => {
    setFoldWorking(next);
    writeFoldWorkingSessions(next);
  }, []);

  const primaryScopeId = `ws:${primaryWorkspaceExpansionId}`;
  const primaryFold = useWorkingSectionExpanded(primaryScopeId);
  const standaloneActiveSessionId =
    connection.sessionContext?.kind === 'standalone'
      ? (connection.sessionId ?? null)
      : null;

  const isEditingPrimaryWorkingRow = useMemo(
    () =>
      editingSessionIdentity !== null
        ? (session: DaemonSessionSummary) =>
            getIdentityForSession(session) === editingSessionIdentity
        : undefined,
    [editingSessionIdentity, getIdentityForSession],
  );

  const primaryPartitionOptions = useMemo(
    () => ({
      enabled: foldWorking && !selectionMode,
      isCurrentSession,
      isSessionUnread,
      isPinnedSession: isPinnedSectionMember,
      isEditingSession: isEditingPrimaryWorkingRow,
    }),
    [
      foldWorking,
      isCurrentSession,
      isEditingPrimaryWorkingRow,
      isPinnedSectionMember,
      isSessionUnread,
      selectionMode,
    ],
  );

  const scopedPartition = useMemo(
    () =>
      partitionWorkingSessions(sourceScopedSessions, primaryPartitionOptions),
    [primaryPartitionOptions, sourceScopedSessions],
  );
  const scopedActiveIds = useMemo(
    () => new Set(scopedPartition.active.map((session) => session.sessionId)),
    [scopedPartition.active],
  );
  const filteredActive = useMemo(
    () =>
      filteredSessions.filter((session) =>
        scopedActiveIds.has(session.sessionId),
      ),
    [filteredSessions, scopedActiveIds],
  );

  const withLoadMore = useCallback(
    (
      buildTree: (
        sessions: readonly DaemonSessionSummary[],
      ) => PrimaryWorkingTreeSection,
    ) =>
      (
        children?: ReactNode,
        flat?: {
          previewLimited: boolean;
          rootCount: number;
          visibleCount: number;
        },
        mode?: PrimaryWorkingPartitionMode,
        visible?: DaemonSessionSummary[],
      ): ReactNode => {
        let foldNode: ReactNode = null;
        if (mode) {
          if (scopedPartition.workingRootCount > 0) {
            const workingTree = buildTree(scopedPartition.working);
            if (primaryFold.expanded && visible) {
              // Expanded working rows join primaryVisibleSessions through this shared array.
              for (const row of workingTree.rows) visible.push(row.session);
            }
            foldNode = (
              <WorkingSessionsFold
                scopeId={primaryScopeId}
                count={scopedPartition.workingRootCount}
                itemCount={workingTree.rootCount}
                focusedRootIndex={workingTree.focusedRootIndex}
                expanded={primaryFold.expanded}
                onToggle={primaryFold.toggle}
                renderChildren={(limit) => workingTree.renderNodes(limit)}
              />
            );
          }
        }
        return (
          <>
            <WorkspaceLoadMoreFooter
              pages={primaryPagedSessions}
              {...flat}
              onExpandVisible={flat ? onExpandVisible : undefined}
              buttonClassName={styles.showAllSessions}
              errorClassName={styles.notice}
            >
              {children}
            </WorkspaceLoadMoreFooter>
            {foldNode}
          </>
        );
      },
    [
      onExpandVisible,
      primaryFold.expanded,
      primaryFold.toggle,
      primaryPagedSessions,
      primaryScopeId,
      scopedPartition,
    ],
  );

  const menuProps = useMemo(
    () => ({ foldWorking, onFoldWorkingChange: changeFoldWorking }),
    [changeFoldWorking, foldWorking],
  );

  const recentProps = useMemo(
    () => ({
      foldWorking,
      editingRecent,
      isCurrentSession: (
        session: DaemonSessionSummary,
        workspaceCwd?: string,
      ) => {
        if (workspaceCwd === undefined || session.sourceType === 'standalone') {
          return (
            standaloneActiveSessionId !== null &&
            standaloneActiveSessionId === session.sessionId
          );
        }
        return isCurrentSession({ ...session, workspaceCwd });
      },
      isSessionUnread: (
        session: DaemonSessionSummary,
        workspaceCwd?: string,
      ) => {
        if (workspaceCwd === undefined || session.sourceType === 'standalone') {
          return false;
        }
        return isSessionUnread({ ...session, workspaceCwd });
      },
      isEditingSession: (
        session: DaemonSessionSummary,
        workspaceCwd?: string,
      ) => {
        if (
          workspaceCwd === undefined ||
          session.sourceType === 'standalone' ||
          editingSessionIdentity === null
        ) {
          return false;
        }
        return (
          getIdentityForSession({ ...session, workspaceCwd }) ===
          editingSessionIdentity
        );
      },
    }),
    [
      editingRecent,
      editingSessionIdentity,
      foldWorking,
      getIdentityForSession,
      isCurrentSession,
      isSessionUnread,
      standaloneActiveSessionId,
    ],
  );

  const activityDateProps = useMemo(
    () => ({
      foldWorking: foldWorking && !selectionMode,
      editingRecent,
      isCurrentSession,
      isSessionUnread,
    }),
    [
      editingRecent,
      foldWorking,
      isCurrentSession,
      isSessionUnread,
      selectionMode,
    ],
  );

  return useMemo(
    () => ({
      foldWorking,
      menuProps,
      filteredActive,
      scopedActive: scopedPartition.active,
      withLoadMore,
      recentProps,
      activityDateProps,
    }),
    [
      activityDateProps,
      filteredActive,
      foldWorking,
      menuProps,
      recentProps,
      scopedPartition.active,
      withLoadMore,
    ],
  );
}
