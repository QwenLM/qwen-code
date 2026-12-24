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

  const filteredPartition = useMemo(
    () => partitionWorkingSessions(filteredSessions, primaryPartitionOptions),
    [filteredSessions, primaryPartitionOptions],
  );

  const scopedPartition = useMemo(
    () =>
      partitionWorkingSessions(sourceScopedSessions, primaryPartitionOptions),
    [primaryPartitionOptions, sourceScopedSessions],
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
          const partition =
            mode === 'scoped' ? scopedPartition : filteredPartition;
          if (partition.workingRootCount > 0) {
            const workingTree = buildTree(partition.working);
            if (primaryFold.expanded && visible) {
              // Expanded working rows join primaryVisibleSessions through this shared array.
              for (const row of workingTree.rows) visible.push(row.session);
            }
            foldNode = (
              <WorkingSessionsFold
                scopeId={primaryScopeId}
                count={partition.workingRootCount}
                itemCount={workingTree.rootCount}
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
      filteredPartition,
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
      isCurrentSession,
      isSessionUnread,
    }),
    [foldWorking, isCurrentSession, isSessionUnread, selectionMode],
  );

  return useMemo(
    () => ({
      foldWorking,
      menuProps,
      filteredActive: filteredPartition.active,
      scopedActive: scopedPartition.active,
      withLoadMore,
      recentProps,
      activityDateProps,
    }),
    [
      activityDateProps,
      filteredPartition.active,
      foldWorking,
      menuProps,
      recentProps,
      scopedPartition.active,
      withLoadMore,
    ],
  );
}
