import {
  DaemonSessionProvider,
  DaemonWorkspaceProvider,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useContext, useMemo, type ReactNode } from 'react';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { getDaemonToken } from '../../config/daemon';
import {
  TurnNotificationContext,
  withoutNotificationTarget,
} from '../../daemon/session/turn-notification-context';
import {
  remotePanelLinkOpener,
  SessionLinkOpenerContext,
} from '../messages/session-link';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import { ChatPane } from '../ChatPane';
import type { TurnOutputOpenRequest } from './TurnOutputs';

/** A session on another daemon, reached over this browser's own connection. */
export interface RemoteSessionTarget {
  daemonLink: string;
  origin: string;
  /** Absent for a link to another workspace on the same daemon. */
  workspaceGeneration?: string;
}

interface SessionPanelProps {
  tabId: string;
  sessionId: string;
  workspaceCwd: string;
  title: string;
  remote?: RemoteSessionTarget;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
}

/**
 * Another session, live, beside this one: where a message sent with `/send`
 * runs. Read-only, but its approvals and questions still show, since nobody
 * else may be watching it.
 */
export function SessionPanel({
  tabId,
  sessionId,
  workspaceCwd,
  title,
  remote,
  onRightPanelOpen,
  onArtifactsChange,
  onError,
  onImageIngestionNotice,
}: SessionPanelProps) {
  const session = (
    <DaemonSessionProvider
      sessionId={sessionId}
      workspaceCwd={workspaceCwd}
      workspaceGeneration={remote?.workspaceGeneration}
      // Its own attachment, apart from the main view and split panes.
      clientId={`session-tab:${tabId}`}
      autoConnect
      historyPageSize={WEB_SHELL_HISTORY_PAGE_SIZE}
      subagentTranscriptMode="summary"
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      suppressOwnUserEcho
    >
      <ChatPane
        title={title}
        workspaceCwd={workspaceCwd}
        embedded
        readOnly
        onError={onError}
        onImageIngestionNotice={onImageIngestionNotice}
        // The page's right panel reads the page's daemon, not this one.
        onRightPanelOpen={remote ? undefined : onRightPanelOpen}
        onPaneArtifactsChange={remote ? undefined : onArtifactsChange}
      />
    </DaemonSessionProvider>
  );
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="session-panel">
      <div className="min-h-0 flex-1">
        {remote ? (
          <RemoteSessionScope remote={remote} workspaceCwd={workspaceCwd}>
            {session}
          </RemoteSessionScope>
        ) : (
          session
        )}
      </div>
    </div>
  );
}

/** The other daemon's connection, links and notifications for its panel. */
function RemoteSessionScope({
  remote,
  workspaceCwd,
  children,
}: {
  remote: RemoteSessionTarget;
  workspaceCwd: string;
  children: ReactNode;
}) {
  const pageNotifications = useContext(TurnNotificationContext);
  const notifications = useMemo(
    () => pageNotifications && withoutNotificationTarget(pageNotifications),
    [pageNotifications],
  );
  const openLink = useMemo(
    () => remotePanelLinkOpener({ ...remote, workspaceCwd }),
    [remote, workspaceCwd],
  );
  return (
    <DaemonWorkspaceProvider
      baseUrl={remote.origin}
      token={getDaemonToken(remote.origin)}
      workspaceCwd={workspaceCwd}
    >
      <TurnNotificationContext.Provider value={notifications}>
        <SessionLinkOpenerContext.Provider value={openLink}>
          {children}
        </SessionLinkOpenerContext.Provider>
      </TurnNotificationContext.Provider>
    </DaemonWorkspaceProvider>
  );
}
