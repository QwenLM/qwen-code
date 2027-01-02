/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  useCallback,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import type {
  DaemonClient,
  DaemonSessionSummary,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  useDaemonSessionOwnerGuard,
  type DaemonConnectionState,
  type DaemonSessionOwnerGuard,
  type DaemonStreamingState,
} from '@qwen-code/web-shell/daemon-react-sdk';
import { useI18n } from '../../i18n';
import type { QueuedPrompt } from '../QueuedPromptDisplay';
import type { UseQueuedPromptsResult } from '../../hooks/useQueuedPrompts';
import { dispatchRetarget, SessionRetargetBar } from './SessionStackSyncCard';

type RetargetSendPrompt = (
  text: string,
  images: undefined,
  files: undefined,
  options: {
    ownerRef: { current: ReturnType<DaemonSessionOwnerGuard['capture']> };
    suppressInputHistory: true;
    skipPrepareSubmit: true;
    onAdmitted: () => void;
  },
) => Promise<unknown>;

export interface SessionRetargetBarHostProps {
  client: DaemonClient;
  session: DaemonSessionSummary | undefined;
  queuedPrompts: readonly QueuedPrompt[];
  sessionWriteBlocked: boolean;
  sidebarSwitchingSessionId: string | null;
  showMissingSessionState: boolean;
  connection: DaemonConnectionState;
  connectionRef: RefObject<DaemonConnectionState>;
  workspaces?: readonly DaemonWorkspaceCapability[];
  lockedWorkspaceCwd?: string;
  canSync: () => boolean;
  queueBlocked: boolean;
  streamingStateRef: RefObject<DaemonStreamingState>;
  sessionHasActivePromptRef: RefObject<boolean>;
  enqueuePrompt: UseQueuedPromptsResult['enqueuePrompt'];
  sendPrompt: RetargetSendPrompt;
  sentKeys: ReadonlySet<string>;
  setSentKeys: Dispatch<SetStateAction<ReadonlySet<string>>>;
}

export function SessionRetargetBarHost({
  client,
  session,
  queuedPrompts,
  sessionWriteBlocked,
  sidebarSwitchingSessionId,
  showMissingSessionState,
  connection,
  connectionRef,
  workspaces,
  lockedWorkspaceCwd,
  canSync,
  queueBlocked,
  streamingStateRef,
  sessionHasActivePromptRef,
  enqueuePrompt,
  sendPrompt,
  sentKeys,
  setSentKeys,
}: SessionRetargetBarHostProps) {
  const { t } = useI18n();
  const sessionOwnerGuard = useDaemonSessionOwnerGuard();
  const onSentChange = useCallback(
    (key: string, sent: boolean) => {
      setSentKeys((previous) => {
        if (previous.has(key) === sent) return previous;
        const next = new Set(previous);
        if (sent) next.add(key);
        else next.delete(key);
        return next;
      });
    },
    [setSentKeys],
  );
  if (
    !session ||
    sessionWriteBlocked ||
    sidebarSwitchingSessionId ||
    showMissingSessionState ||
    connection.sessionContext?.kind === 'standalone' ||
    connection.status !== 'connected' ||
    connection.runtimeStopped
  ) {
    return null;
  }
  return (
    <SessionRetargetBar
      client={client}
      session={session}
      clientId={connection.clientId}
      connectionCapabilities={connection.capabilities}
      connectionWorkspaceCwd={connection.workspaceCwd}
      workspaces={workspaces}
      lockedWorkspaceCwd={lockedWorkspaceCwd}
      queuedPrompts={queuedPrompts}
      sentKeys={sentKeys}
      onSentChange={onSentChange}
      onSendSyncFollowUp={(id, prompt, onAdmitted, onRemoved) =>
        dispatchRetarget({
          t,
          id,
          workspaceCwd: connection.workspaceCwd,
          current: connectionRef.current,
          blocked: !canSync(),
          busy:
            streamingStateRef.current !== 'idle' ||
            sessionHasActivePromptRef.current,
          queueBlocked,
          enqueue: () =>
            enqueuePrompt(
              prompt,
              undefined,
              undefined,
              undefined,
              undefined,
              onAdmitted,
              prompt,
              undefined,
              undefined,
              true,
              { restoreOnFailure: false, onRemoved },
            ),
          send: (admit) =>
            sendPrompt(prompt, undefined, undefined, {
              ownerRef: { current: sessionOwnerGuard.capture() },
              suppressInputHistory: true,
              skipPrepareSubmit: true,
              onAdmitted: admit,
            }),
        })
      }
    />
  );
}
