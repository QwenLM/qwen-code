/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { WebShellBuiltinAtProvidersConfig } from '../customization';
import type { DaemonConnectionState } from '../daemon/session/types';
import type { DaemonWorkspaceContextValue } from '../daemon/workspace/types';
import type { getTranslator } from '../i18n';
import { isBuiltinProviderEnabled } from './useAtMentionMenu';
import {
  createSessionReferenceTag,
  SESSION_PROVIDER_ID,
} from './useAtMentionSources';
import type { ContinuationDraft } from './useComposerContinuation';
import type { EditorHandle } from './useComposerCore';

type DaemonClient = DaemonWorkspaceContextValue['client'];
type WorkspaceDraft = ContinuationDraft & { client: DaemonClient };

const SUMMARY_INTERVAL = 10;

function useSummaryMilestone(
  backend: string,
  workspace: string | undefined,
  sessionId: string | undefined,
  count = 0,
) {
  const milestone = Math.floor(count / SUMMARY_INTERVAL);
  const key =
    sessionId && workspace && Number.isSafeInteger(count) && milestone > 0
      ? 'qwen-long-session:' + JSON.stringify([backend, workspace, sessionId])
      : undefined;
  const [dismissed, setDismissed] = useState<{
    key: string;
    milestone: number;
  }>();
  const visible = useMemo(() => {
    if (!key || (dismissed?.key === key && dismissed.milestone >= milestone))
      return false;
    try {
      return !(Number(localStorage.getItem(key)) >= milestone);
    } catch {
      return true;
    }
  }, [dismissed, key, milestone]);

  const dismiss = useCallback(() => {
    if (!key) return;
    setDismissed({ key, milestone });
    try {
      localStorage.setItem(key, String(milestone));
    } catch {
      // The in-memory dismissal still works in restricted browser contexts.
    }
  }, [key, milestone]);

  return visible ? dismiss : undefined;
}

export function useContinuationDraft(
  client: DaemonClient,
  cwd: string | undefined,
  sessionId: string | undefined,
) {
  const [continuation, setDraft] = useState<WorkspaceDraft>();
  const continuationDraft =
    !sessionId && continuation?.client === client && continuation.cwd === cwd
      ? continuation
      : undefined;
  useEffect(() => {
    if (
      continuation &&
      (continuation.client !== client ||
        continuation.cwd !== cwd ||
        (sessionId && sessionId !== continuation.sessionId))
    ) {
      setDraft(undefined);
    }
  }, [continuation, cwd, sessionId, client]);
  const setContinuation = useCallback(
    (draft: ContinuationDraft | undefined) => {
      setDraft(draft && { ...draft, client });
    },
    [client],
  );
  return { continuationDraft, setContinuation };
}

export async function canReadContinuation(source: WorkspaceDraft) {
  const page = await source.client
    .workspaceByCwd(source.cwd)
    .getSessionTurnIndexPage(source.sessionId, { limit: 1 })
    .catch(() => undefined);
  return !!page?.totalTurns && page.sessionId === source.sessionId;
}

interface ReminderOptions {
  workspace: DaemonWorkspaceContextValue;
  connection: DaemonConnectionState;
  editorRef: RefObject<EditorHandle | null>;
  builtinAtProviders?: WebShellBuiltinAtProvidersConfig;
  cwd?: string;
  title?: string;
  blocked: boolean;
  t: ReturnType<typeof getTranslator>;
  onUnsupported: () => void;
  createNewSession: (
    intent: { kind: 'inherit' },
    options: {
      gitIntent: { mode: 'current' };
      continuation: ContinuationDraft;
    },
  ) => Promise<boolean>;
  connectionRef: RefObject<DaemonConnectionState>;
  sessionOpenInvocationRef: RefObject<number>;
  appMountedRef: RefObject<boolean>;
  workspaceClientRef: RefObject<DaemonClient>;
  onSessionIdChange?: (id: undefined) => void;
}

export function useLongSessionReminder({
  workspace,
  connection,
  editorRef,
  builtinAtProviders,
  cwd,
  title,
  blocked,
  t,
  onUnsupported,
  createNewSession,
  connectionRef,
  sessionOpenInvocationRef,
  appMountedRef,
  workspaceClientRef,
  onSessionIdChange,
}: ReminderOptions) {
  const pending = useRef(false);
  const { sessionId, contextSummaryCount } = connection;
  const dismiss = useSummaryMilestone(
    workspace.baseUrl,
    cwd,
    sessionId,
    contextSummaryCount,
  );
  if (
    !dismiss ||
    blocked ||
    !sessionId ||
    !cwd ||
    connection.workspaceCwd !== cwd ||
    connection.status !== 'connected' ||
    connection.loadingTranscript ||
    !workspace.capabilities?.features?.includes('session_references') ||
    !isBuiltinProviderEnabled(SESSION_PROVIDER_ID, builtinAtProviders) ||
    !workspace.capabilities.workspaces?.some(
      (entry) =>
        entry.cwd === cwd &&
        entry.trusted &&
        !entry.ssh &&
        entry.kind !== 'live',
    )
  )
    return undefined;

  const accept = async () => {
    if (pending.current || connectionRef.current.sessionId !== sessionId)
      return;
    const input = editorRef.current?.getContinuationInput?.();
    if (!input) return onUnsupported();
    const prefilled = !input.text.trim();
    const draft: ContinuationDraft = {
      sessionId,
      cwd,
      prefilled,
      text: prefilled ? t('editor.continuationPrompt') : input.text,
      reference: createSessionReferenceTag(
        sessionId,
        title || t('sidebar.untitledSession'),
      ),
      files: input.files,
    };
    pending.current = true;
    try {
      const opened = createNewSession(
        { kind: 'inherit' },
        { gitIntent: { mode: 'current' }, continuation: draft },
      );
      const invocation = sessionOpenInvocationRef.current;
      if (
        !(await opened) ||
        invocation !== sessionOpenInvocationRef.current ||
        workspace.client !== workspaceClientRef.current ||
        !appMountedRef.current
      )
        return;
      dismiss();
      onSessionIdChange?.(undefined);
    } finally {
      pending.current = false;
    }
  };
  return { accept, dismiss };
}
