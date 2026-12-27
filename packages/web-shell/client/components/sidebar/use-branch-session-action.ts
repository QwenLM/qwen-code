import type { DaemonSessionSummary } from '@qwen-code/sdk/daemon';
import { useCallback, useMemo, type RefObject } from 'react';
import { isWebShellSessionSource } from '../../constants/sessions';
import { useI18n } from '../../i18n';
import { hasLiveWork } from '../../session-catalog/session-live-work';
import type { SessionActionSheetItem } from './SessionActionSheet';

export function useBranchSessionAction({
  workspaceCwd,
  catalogCwd,
  sessions,
  pinnedSessions,
  getIdentity,
  busyIds,
  busyIdsRef,
  transitioning,
  setBusy,
  onBranch,
  onError,
}: {
  workspaceCwd: string | undefined;
  catalogCwd: string | undefined;
  sessions: readonly DaemonSessionSummary[];
  pinnedSessions: readonly DaemonSessionSummary[];
  getIdentity: (session: DaemonSessionSummary) => string;
  busyIds: ReadonlySet<string>;
  busyIdsRef: RefObject<ReadonlySet<string>>;
  transitioning: boolean;
  setBusy: (sessionId: string, busy: boolean, workspaceCwd: string) => void;
  onBranch?: (sessionId: string, workspaceCwd: string) => Promise<void>;
  onError: (error: unknown, fallback: string) => void;
}) {
  const { t } = useI18n();
  const primaryWorktreeRows = useMemo(() => {
    // Some persisted Worktree summaries report their checkout as workspaceCwd.
    // Use the scoped catalog to establish their owning workspace.
    return new Set(
      workspaceCwd && catalogCwd === workspaceCwd
        ? [...sessions, ...pinnedSessions]
            .filter(
              (session) => session.worktree?.path === session.workspaceCwd,
            )
            .map(getIdentity)
        : [],
    );
  }, [catalogCwd, getIdentity, pinnedSessions, sessions, workspaceCwd]);

  return useCallback(
    (session: DaemonSessionSummary): SessionActionSheetItem | undefined => {
      const identity = getIdentity(session);
      if (
        !onBranch ||
        !workspaceCwd ||
        (session.workspaceCwd !== workspaceCwd &&
          !primaryWorktreeRows.has(identity)) ||
        session.isArchived ||
        !isWebShellSessionSource(session.sourceType)
      )
        return;
      const { sessionId } = session;
      const branchIdentity = getIdentity({ ...session, workspaceCwd });
      const disabled =
        transitioning ||
        busyIds.has(identity) ||
        busyIds.has(branchIdentity) ||
        hasLiveWork(session) ||
        Boolean(session.backgroundTurn || session.pendingPromptCount);
      return {
        id: 'branch',
        label: t('sidebar.branch'),
        disabled,
        onSelect: () => {
          if (
            disabled ||
            busyIdsRef.current.has(identity) ||
            busyIdsRef.current.has(branchIdentity)
          )
            return;
          setBusy(sessionId, true, workspaceCwd);
          void onBranch(sessionId, workspaceCwd)
            .catch((error) => onError(error, t('branch.failed')))
            .finally(() => setBusy(sessionId, false, workspaceCwd));
        },
      };
    },
    [
      busyIds,
      busyIdsRef,
      getIdentity,
      onBranch,
      onError,
      primaryWorktreeRows,
      setBusy,
      t,
      transitioning,
      workspaceCwd,
    ],
  );
}
