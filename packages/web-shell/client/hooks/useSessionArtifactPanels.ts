import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  DaemonSessionSubSessionTaskStatus,
  SessionAgentRunFrame,
} from '@qwen-code/sdk/daemon';
import type { ArtifactPanelTab } from '../components/artifacts/ArtifactPanel';
import { remoteSessionTabId } from '../utils/remote-session-resolver';

interface SessionArtifactPanelOptions {
  lockedWorkspaceCwd?: string;
  showWorkspaceLockedError: () => void;
  artifactPanelOpenRef: RefObject<boolean>;
  getDefaultReviewPanelWidth: () => number;
  setArtifactPanelTabs: Dispatch<SetStateAction<ArtifactPanelTab[]>>;
  setActiveArtifactPanelTabId: (id: string) => void;
  setArtifactPanelWidth: Dispatch<SetStateAction<number>>;
  setArtifactPanelOpen: (open: boolean) => void;
}

export function useSessionArtifactPanels({
  lockedWorkspaceCwd,
  showWorkspaceLockedError,
  artifactPanelOpenRef,
  getDefaultReviewPanelWidth,
  setArtifactPanelTabs,
  setActiveArtifactPanelTabId,
  setArtifactPanelWidth,
  setArtifactPanelOpen,
}: SessionArtifactPanelOptions) {
  const openTab = useCallback(
    (tab: ArtifactPanelTab) => {
      setArtifactPanelTabs((tabs) =>
        tabs.some((item) => item.id === tab.id) ? tabs : [...tabs, tab],
      );
      setActiveArtifactPanelTabId(tab.id);
      setArtifactPanelWidth((width) =>
        artifactPanelOpenRef.current ? width : getDefaultReviewPanelWidth(),
      );
      setArtifactPanelOpen(true);
    },
    [
      artifactPanelOpenRef,
      getDefaultReviewPanelWidth,
      setActiveArtifactPanelTabId,
      setArtifactPanelOpen,
      setArtifactPanelTabs,
      setArtifactPanelWidth,
    ],
  );
  const openSessionPanel = useCallback(
    (
      task: Pick<
        DaemonSessionSubSessionTaskStatus,
        'sessionId' | 'workspaceCwd' | 'label'
      >,
    ) => {
      if (lockedWorkspaceCwd && task.workspaceCwd !== lockedWorkspaceCwd) {
        showWorkspaceLockedError();
        return;
      }
      openTab({
        id: `session:${task.sessionId}`,
        kind: 'session',
        title: task.label || task.sessionId.slice(0, 8),
        sessionId: task.sessionId,
        workspaceCwd: task.workspaceCwd,
      });
    },
    [lockedWorkspaceCwd, openTab, showWorkspaceLockedError],
  );
  const openRemoteSessionPanel = useCallback(
    (run: SessionAgentRunFrame) => {
      const target = run.remoteTarget;
      if (!target) return;
      if (lockedWorkspaceCwd) {
        showWorkspaceLockedError();
        return;
      }
      openTab({
        id: `${remoteSessionTabId(target)}:${run.runId}`,
        kind: 'remote-session',
        title: run.author.name || target.nativeSessionId.slice(0, 8),
        target,
        hostRun: {
          sourceSessionId: run.sessionId,
          runId: run.runId,
          agentName: run.author.name,
        },
      });
    },
    [lockedWorkspaceCwd, openTab, showWorkspaceLockedError],
  );

  return { openSessionPanel, openRemoteSessionPanel };
}
