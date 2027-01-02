import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { isAskUserPermissionBlock } from '../../adapters/transcriptAdapter';
import { useDaemonPromptSettled } from '../../daemon/session/DaemonSessionProvider';
import {
  resolveSidebarSessionStatus,
  type SidebarSessionStatusKind,
} from '../sidebar/SessionStatusIcon';
import {
  DaemonSessionProvider,
  useActions,
  useConnection,
  usePromptStatus,
  useTranscriptBlocks,
  useTranscriptHistory,
  useWorkspace,
} from '@qwen-code/web-shell/daemon-react-sdk';
import {
  WEB_SHELL_HISTORY_PAGE_SIZE,
  WEB_SHELL_MAX_TRANSCRIPT_BLOCKS,
} from '../../constants/sessions';
import type { TurnOutputOpenRequest } from './TurnOutputs';
import type { DaemonSessionArtifact } from '@qwen-code/sdk/daemon';
import { useI18n } from '../../i18n';
import {
  isModelSetupCommand,
  isModelCommandSnapshotReady,
  resolveModelManagement,
  type WebShellModelManagementOptions,
} from '../../modelManagement';
import type {
  WebShellUnavailableModel,
  WebShellUnavailableModelTooltipMount,
} from '../../unavailableModels';
import { ChatPane } from '../ChatPane';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';

import { SideTaskDraft, type SideTaskDraftState } from './SideTaskDraft';
import type { SideTaskPendingPayload } from './side-task-first-submit';

export interface SideTaskPanelProps {
  onRecoverDraft?: (tabId: string, pending: SideTaskPendingPayload) => boolean;
  draft?: SideTaskDraftState;
  tabId: string;
  sessionId?: string;
  parentSessionId: string;
  workspaceCwd?: string;
  title: string;
  shouldNameFromFirstPrompt?: boolean;
  initialPrompt?: string;
  createSession: (
    tabId: string,
    parentSessionId: string,
    title: string,
  ) => Promise<{ sessionId: string; displayName?: string }>;
  onCreated: (tabId: string, sessionId: string) => void;
  onStatus?: (kind: SidebarSessionStatusKind | null | undefined) => void;
  onCancelled?: () => void;
  onTitleChange: (
    tabId: string,
    title: string,
    fromFirstPrompt?: boolean,
  ) => void;
  onRightPanelOpen?: (request: TurnOutputOpenRequest) => void;
  onArtifactsChange?: (
    sessionId: string,
    artifacts: readonly DaemonSessionArtifact[],
  ) => void;
  onError?: (error: unknown, fallback: string) => void;
  sessionWorkflowEnabled?: boolean;
  modelManagement?: WebShellModelManagementOptions;
  unavailableModels?: readonly WebShellUnavailableModel[];
  mountUnavailableModelTooltip?: WebShellUnavailableModelTooltipMount;
  onImageIngestionNotice?: (tone: 'warning' | 'error', message: string) => void;
  /** Policy refused the stored initial prompt; the parent drops it from the tab. */
  onInitialPromptRefused?: (tabId: string) => void;
}

const FIRST_PROMPT_RENAME_ATTEMPTS = 3;
const MAX_SIDE_TASK_CLIENT_ID_LENGTH = 128;
const VALID_SIDE_TASK_CLIENT_ID = /^[A-Za-z0-9._:-]+$/;

function formatSideTaskClientId(
  parentSessionId: string,
  tabId: string,
  sessionId: string,
): string {
  const raw = `side-task:${parentSessionId}:${tabId}`;
  if (
    raw.length <= MAX_SIDE_TASK_CLIENT_ID_LENGTH &&
    VALID_SIDE_TASK_CLIENT_ID.test(raw)
  ) {
    return raw;
  }
  const safeParent = parentSessionId.replace(/[^A-Za-z0-9._:-]/g, '_');
  const safeSession = sessionId.replace(/[^A-Za-z0-9._:-]/g, '_');
  const withParent = `side-task:${safeParent}:${safeSession}`;
  if (withParent.length <= MAX_SIDE_TASK_CLIENT_ID_LENGTH) {
    return withParent;
  }
  return `side-task:${safeSession}`.slice(0, MAX_SIDE_TASK_CLIENT_ID_LENGTH);
}

export function SideTaskPanel(props: SideTaskPanelProps) {
  const {
    tabId,
    sessionId,
    parentSessionId,
    workspaceCwd,
    onStatus,
    onCancelled,
  } = props;
  if (!sessionId) {
    return props.draft && !props.initialPrompt ? (
      <SideTaskDraft {...props} draft={props.draft} />
    ) : (
      <SideTaskCreation {...props} />
    );
  }

  return (
    <DaemonSessionProvider
      sessionId={sessionId}
      workspaceCwd={workspaceCwd}
      clientId={formatSideTaskClientId(parentSessionId, tabId, sessionId)}
      autoConnect
      historyPageSize={WEB_SHELL_HISTORY_PAGE_SIZE}
      subagentTranscriptMode="summary"
      maxBlocks={WEB_SHELL_MAX_TRANSCRIPT_BLOCKS}
      suppressOwnUserEcho
    >
      {onStatus && onCancelled && (
        <SideTaskStatusBridge
          key={JSON.stringify([workspaceCwd, sessionId])}
          sessionId={sessionId}
          workspaceCwd={workspaceCwd}
          onStatus={onStatus}
          onCancelled={onCancelled}
        />
      )}
      <SideTaskSession {...props} />
    </DaemonSessionProvider>
  );
}

function SideTaskCreation({
  tabId,
  parentSessionId,
  title,
  createSession,
  onCreated,
  onTitleChange,
  onError,
}: Pick<
  SideTaskPanelProps,
  | 'tabId'
  | 'parentSessionId'
  | 'title'
  | 'createSession'
  | 'onCreated'
  | 'onTitleChange'
  | 'onError'
>) {
  const { t } = useI18n();
  const creatingRef = useRef(false);
  const didAttemptCreateRef = useRef(false);
  const mountedRef = useRef(true);
  const [creationError, setCreationError] = useState<unknown>();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const create = useCallback(async () => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreationError(undefined);
    try {
      const created = await createSession(tabId, parentSessionId, title);
      onCreated(tabId, created.sessionId);
      if (mountedRef.current && created.displayName) {
        onTitleChange(tabId, created.displayName);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setCreationError(error);
      onError?.(error, t('sideTask.createFailed'));
    } finally {
      creatingRef.current = false;
    }
  }, [
    createSession,
    onCreated,
    onError,
    onTitleChange,
    parentSessionId,
    t,
    tabId,
    title,
  ]);

  useEffect(() => {
    if (didAttemptCreateRef.current) return;
    didAttemptCreateRef.current = true;
    void create();
  }, [create]);

  if (creationError) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground">
        <span>{t('sideTask.createFailed')}</span>
        <Button type="button" variant="outline" onClick={() => void create()}>
          {t('common.retry')}
        </Button>
      </div>
    );
  }

  return (
    <div
      className="flex h-full items-center justify-center gap-2 text-sm text-muted-foreground"
      role="status"
    >
      <Spinner />
      <span>{t('sideTask.creating')}</span>
    </div>
  );
}

function SideTaskStatusBridge({
  sessionId,
  workspaceCwd,
  onStatus,
  onCancelled,
}: Required<
  Pick<SideTaskPanelProps, 'sessionId' | 'onStatus' | 'onCancelled'>
> & {
  workspaceCwd?: string;
}) {
  const connection = useConnection();
  const prompt = usePromptStatus();
  const blocks = useTranscriptBlocks();
  const connected =
    connection.status === 'connected' &&
    connection.sessionId === sessionId &&
    connection.workspaceCwd === workspaceCwd &&
    !connection.loadingTranscript &&
    !connection.catchingUp;
  const pending = useMemo(
    () =>
      blocks.filter(
        (block) =>
          block.kind === 'permission' &&
          block.resolved === undefined &&
          (block.sessionId === undefined || block.sessionId === sessionId),
      ),
    [blocks, sessionId],
  );
  const kind = resolveSidebarSessionStatus(
    {
      isWaitingForPermission: pending.some(
        (block) => !isAskUserPermissionBlock(block),
      ),
      isWaitingForUserQuestion: pending.length > 0,
      hasActivePrompt: prompt !== 'idle' || Boolean(connection.backgroundTurn),
      retryStatus: connection.retryStatus ?? undefined,
    },
    false,
  );
  const [terminal, setTerminal] = useState<
    SidebarSessionStatusKind | null | undefined
  >();
  const pendingSettlementRef = useRef<{
    kind: SidebarSessionStatusKind | null;
  } | null>(null);
  useDaemonPromptSettled((event) => {
    if (event.sessionId !== sessionId || event.queued) return;
    const settled: SidebarSessionStatusKind | null =
      event.outcome === 'failed'
        ? 'error'
        : event.outcome === 'completed'
          ? 'unread'
          : null;
    if (settled === null) onCancelled();
    if (!connected) {
      pendingSettlementRef.current = { kind: settled };
      return;
    }
    pendingSettlementRef.current = null;
    setTerminal(settled);
  });
  const activeKindRef = useRef<SidebarSessionStatusKind | undefined>(kind);
  useLayoutEffect(() => {
    if (!connected) {
      activeKindRef.current = undefined;
      setTerminal(undefined);
      return;
    }
    if (pendingSettlementRef.current) {
      const settled = pendingSettlementRef.current.kind;
      pendingSettlementRef.current = null;
      activeKindRef.current = kind;
      setTerminal(settled);
      return;
    }
    if (kind && !activeKindRef.current) setTerminal(undefined);
    activeKindRef.current = kind;
  }, [connected, kind]);
  const status = connected ? (kind ?? terminal) : undefined;
  useLayoutEffect(() => {
    onStatus(status);
    return () => onStatus(undefined);
  }, [onStatus, status]);
  return null;
}

function SideTaskSession({
  draft,
  tabId,
  title,
  shouldNameFromFirstPrompt,
  initialPrompt,
  workspaceCwd,
  onTitleChange,
  onRightPanelOpen,
  onArtifactsChange,
  onError,
  sessionWorkflowEnabled,
  modelManagement,
  unavailableModels,
  mountUnavailableModelTooltip,
  onImageIngestionNotice,
  onInitialPromptRefused,
  onRecoverDraft,
}: Omit<
  SideTaskPanelProps,
  'sessionId' | 'parentSessionId' | 'createSession' | 'onCreated'
>) {
  const { t } = useI18n();
  const connection = useConnection();
  const actions = useActions();
  const workspace = useWorkspace();
  const sessionCatalogController = useSessionCatalogController(
    workspace.client,
  );
  const blocks = useTranscriptBlocks();
  const transcriptHistory = useTranscriptHistory();
  const catalogOwnerCwd =
    connection.workspaceCwd &&
    workspaceCwd &&
    connection.workspaceCwd !== workspaceCwd
      ? undefined
      : (connection.workspaceCwd ?? workspaceCwd);
  const hasTextualUserPrompt = blocks.some(
    (block) =>
      block.kind === 'user' &&
      (typeof block.text === 'string'
        ? block.text.trim().length > 0
        : !block.images?.length),
  );
  // Media-only prompts (image, file, or resource link) arrive with empty text
  // (see userBlockBoundaryKey in DaemonSessionProvider). They leave the
  // session unnamed, but they are still user interaction: a retained
  // auto-prompt must not fire on top.
  const hasUserInteraction = blocks.some((block) => {
    if (block.kind === 'user_shell') return true;
    if (block.kind !== 'user') return false;
    if (
      block.images?.length ||
      block.files?.length ||
      block.resourceLinks?.length
    )
      return true;
    return typeof block.text !== 'string' || block.text.trim().length > 0;
  });
  const transcriptSettled =
    connection.status === 'connected' &&
    !connection.loadingTranscript &&
    !connection.catchingUp &&
    !transcriptHistory.loading &&
    !transcriptHistory.hasMore &&
    !transcriptHistory.capacityReached &&
    !transcriptHistory.paginationError;
  const restoredEmptySession = transcriptSettled && !hasUserInteraction;
  const canNameFromFirstPrompt =
    !hasTextualUserPrompt &&
    (shouldNameFromFirstPrompt || (transcriptSettled && !hasTextualUserPrompt));
  useEffect(() => {
    const displayName = connection.displayName?.trim();
    if (displayName) onTitleChange(tabId, displayName);
  }, [connection.displayName, onTitleChange, tabId]);
  const nameFromFirstPrompt = useCallback(
    (text: string) => {
      const nextTitle = Array.from(text.trim()).slice(0, 200).join('');
      if (!nextTitle) return;
      onTitleChange(tabId, nextTitle);
      void (async () => {
        let lastError: unknown;
        for (
          let attempt = 0;
          attempt < FIRST_PROMPT_RENAME_ATTEMPTS;
          attempt++
        ) {
          try {
            await actions.renameSession(nextTitle);
            if (connection.sessionId && catalogOwnerCwd) {
              sessionCatalogController.renamed(
                catalogOwnerCwd,
                connection.sessionId,
                nextTitle,
              );
            }
            onTitleChange(tabId, nextTitle, true);
            return;
          } catch (error) {
            lastError = error;
          }
        }
        if (catalogOwnerCwd) {
          sessionCatalogController.invalidateWorkspace(catalogOwnerCwd);
        }
        onError?.(lastError, t('sideTask.renameFailed'));
      })();
    },
    [
      actions,
      catalogOwnerCwd,
      connection.sessionId,
      onError,
      onTitleChange,
      sessionCatalogController,
      t,
      tabId,
    ],
  );
  const initialPromptSentRef = useRef(false);
  const waitingForCommandSnapshot = Boolean(
    initialPrompt?.trim() &&
      restoredEmptySession &&
      !initialPromptSentRef.current &&
      !resolveModelManagement(modelManagement).allowAdd &&
      !isModelCommandSnapshotReady(connection.commands) &&
      isModelSetupCommand(initialPrompt),
  );
  const commandWaitNoticeRef = useRef(onImageIngestionNotice);
  commandWaitNoticeRef.current = onImageIngestionNotice;
  useEffect(() => {
    if (!waitingForCommandSnapshot) return;
    const timer = setTimeout(() => {
      commandWaitNoticeRef.current?.(
        'warning',
        t('sideTask.commandsLoadingTimedOut'),
      );
    }, 5_000);
    return () => clearTimeout(timer);
  }, [waitingForCommandSnapshot, initialPrompt, connection.sessionId, t]);

  useEffect(() => {
    const prompt = initialPrompt?.trim();
    if (
      !prompt ||
      !restoredEmptySession ||
      initialPromptSentRef.current ||
      waitingForCommandSnapshot
    )
      return;
    initialPromptSentRef.current = true;
    if (
      !resolveModelManagement(modelManagement).allowAdd &&
      isModelSetupCommand(prompt, connection.commands)
    ) {
      onImageIngestionNotice?.('warning', t('settings.models.addDisabled'));
      onInitialPromptRefused?.(tabId);
      return;
    }
    actions
      .sendPrompt(prompt, {
        onAdmitted: () => {
          if (connection.sessionId && catalogOwnerCwd) {
            sessionCatalogController.promptAdmitted(
              catalogOwnerCwd,
              connection.sessionId,
            );
          }
          nameFromFirstPrompt(prompt);
        },
      })
      .catch((error: unknown) => {
        initialPromptSentRef.current = false;
        onError?.(error, t('sideTask.promptFailed'));
      });
  }, [
    actions,
    catalogOwnerCwd,
    connection.commands,
    connection.sessionId,
    initialPrompt,
    modelManagement,
    onImageIngestionNotice,
    onInitialPromptRefused,
    nameFromFirstPrompt,
    onError,
    restoredEmptySession,
    waitingForCommandSnapshot,
    sessionCatalogController,
    t,
    tabId,
  ]);

  const pending = draft?.pending;
  const restore = hasUserInteraction ? undefined : draft?.restore;
  const recoverable = pending ?? restore;
  const { workflow, mode, plan } = recoverable?.choices ?? {};
  const workflowReady =
    workflow === undefined ||
    (connection.workflowModeStatus === 'ready' &&
      connection.workflowMode &&
      (!workflow || connection.workflowMode.available));
  const modeReady =
    (mode === undefined && plan === undefined) ||
    (connection.currentMode &&
      (connection.currentMode !== 'plan' || connection.planExecutionMode));
  const syncing =
    connection.workflowModeStatus === 'syncing' ||
    connection.workflowModePending;
  const choicesReady = !syncing && workflowReady && modeReady;
  const [editing, setEditing] = useState(Boolean(pending?.editOnly));
  const [, forceDraftUpdate] = useReducer((value: number) => value + 1, 0);
  const [recoverBlocked, setRecoverBlocked] = useState(false);
  const childUnavailable = Boolean(
    recoverable &&
      !connection.sessionId &&
      (connection.status === 'error' ||
        connection.status === 'disconnected' ||
        draft?.childUnavailable),
  );
  useEffect(() => {
    if (!draft) return;
    const listeners = (draft.listeners ??= new Set());
    listeners.add(forceDraftUpdate);
    return () => {
      listeners.delete(forceDraftUpdate);
    };
  }, [draft]);
  useEffect(() => {
    if (draft) draft.childUnavailable = childUnavailable;
  }, [draft, childUnavailable]);
  useEffect(() => {
    if (draft?.restore && hasUserInteraction) {
      draft.restore = undefined;
      draft.restoreOwner = undefined;
    }
  }, [draft, hasUserInteraction, draft?.restore]);
  if (!connection.sessionId) {
    if (childUnavailable && recoverable) {
      return (
        <div
          className="flex h-full flex-col items-center justify-center gap-3 p-4 text-sm text-muted-foreground"
          role="alert"
        >
          <span>{t('sideTask.promptFailed')}</span>
          <pre className="max-h-64 max-w-full select-text overflow-auto whitespace-pre-wrap text-foreground">
            {recoverable.text}
          </pre>
          {recoverable.images?.length ? (
            <span className="max-w-full truncate text-xs text-foreground">
              {t('queue.imageCount', { count: recoverable.images.length })}
            </span>
          ) : null}
          {recoverable.files?.length ? (
            <span className="max-w-full truncate text-xs text-foreground">
              {recoverable.files.map((file) => file.name).join(', ')}
            </span>
          ) : null}
          {recoverBlocked ? (
            <span role="alert">{t('sideTask.recoverDraftBlocked')}</span>
          ) : null}
          {onRecoverDraft ? (
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                setRecoverBlocked(onRecoverDraft(tabId, recoverable) === false)
              }
            >
              {t('userMessage.edit')}
            </Button>
          ) : null}
        </div>
      );
    }
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  if (
    (pending || restore) &&
    !editing &&
    (!restoredEmptySession || !choicesReady)
  ) {
    // Transcript replay can finish before the child's authoritative config read.
    const waiting = !transcriptSettled || (restoredEmptySession && syncing);
    return (
      <div
        className="flex h-full flex-col items-center justify-center gap-3 text-sm text-muted-foreground"
        role="status"
      >
        {waiting ? <Spinner /> : <span>{t('sideTask.promptFailed')}</span>}
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            if (pending) {
              pending.editOnly = true;
            } else if (restore && draft) {
              draft.restore = undefined;
              draft.restoreOwner = undefined;
              draft.pending = { ...restore, editOnly: true };
            }
            setEditing(true);
          }}
        >
          {t('userMessage.edit')}
        </Button>
      </div>
    );
  }
  return (
    <ChatPane
      title={connection.displayName?.trim() || title}
      workspaceCwd={workspaceCwd}
      onError={onError}
      onImageIngestionNotice={onImageIngestionNotice}
      embedded
      sideTaskDraft={
        restore
          ? connection.status === 'connected' &&
            restoredEmptySession &&
            choicesReady
            ? draft
            : undefined
          : restoredEmptySession ||
              editing ||
              (draft?.preparing && !hasUserInteraction)
            ? draft
            : undefined
      }
      onFirstPromptAdmitted={
        canNameFromFirstPrompt ? nameFromFirstPrompt : undefined
      }
      onRightPanelOpen={onRightPanelOpen}
      onPaneArtifactsChange={onArtifactsChange}
      sessionWorkflowEnabled={sessionWorkflowEnabled}
      modelManagement={modelManagement}
      unavailableModels={unavailableModels}
      mountUnavailableModelTooltip={mountUnavailableModelTooltip}
    />
  );
}
