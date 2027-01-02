import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  DaemonSessionProvider,
  useActions,
  useConnection,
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
import { isCommandPrefix } from '../composer/shell-mode-input';
import {
  SideTaskQuoteContext,
  SideTaskQuoteSelectionContext,
  type SideTaskQuoteResult,
  type SideTaskQuoteSelection,
  type SideTaskQuoteSelectionContextValue,
} from '../reply-quote-bridge';
import type { TableComposer } from '../table-selection/TableSelectionAction';
import {
  exceedsExpandedPromptLength,
  formatReplyQuoteBodyAsBlockquote,
  formatReplyQuotePreview,
  MAX_QUOTED_PROMPT_LENGTH,
} from '../../utils/reply-quote';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';
import { useSessionCatalogController } from '../../session-catalog/session-catalog-hooks';

interface SideTaskPanelProps {
  tabId: string;
  sessionId?: string;
  parentSessionId: string;
  parentComposer?: TableComposer;
  initialSelectedQuotes?: readonly SideTaskQuoteSelection[];
  onSelectedQuotesChange?: (quotes: readonly SideTaskQuoteSelection[]) => void;
  selectionOwnerKey?: string;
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
const QUOTE_PREVIEW_LENGTH = 120;

interface StoredSideTaskQuoteSelection extends SideTaskQuoteSelection {
  preview: string;
}

const EMPTY_QUOTE_SELECTIONS: readonly StoredSideTaskQuoteSelection[] = [];
const getEmptyQuoteSelections = () => EMPTY_QUOTE_SELECTIONS;

type QuoteAppendOutcome = SideTaskQuoteResult | 'oversized';
type BatchQuoteNotice = 'command' | 'oversized' | null;

interface SideTaskSelectionStore extends SideTaskQuoteSelectionContextValue {
  getSelected: () => readonly StoredSideTaskQuoteSelection[];
  remove: (messageId: string) => void;
  clear: () => void;
}

function createSideTaskSelectionStore(
  initial: readonly SideTaskQuoteSelection[] = [],
  onChange?: (quotes: readonly SideTaskQuoteSelection[]) => void,
): SideTaskSelectionStore {
  let selected: readonly StoredSideTaskQuoteSelection[] =
    initial.length === 0
      ? EMPTY_QUOTE_SELECTIONS
      : initial.map((quote) => ({
          ...quote,
          preview: formatReplyQuotePreview(quote.answer, QUOTE_PREVIEW_LENGTH),
        }));
  let ids = new Set(selected.map((quote) => quote.messageId));
  const listeners = new Set<() => void>();
  const emit = () => {
    listeners.forEach((listener) => listener());
  };
  const update = (next: readonly StoredSideTaskQuoteSelection[]) => {
    selected = next;
    ids = new Set(next.map((quote) => quote.messageId));
    emit();
    onChange?.(selected);
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSelected: () => selected,
    isSelected: (messageId) => ids.has(messageId),
    toggle(quote) {
      if (ids.has(quote.messageId)) {
        update(selected.filter((item) => item.messageId !== quote.messageId));
        return;
      }
      update([
        ...selected,
        {
          ...quote,
          preview: formatReplyQuotePreview(quote.answer, QUOTE_PREVIEW_LENGTH),
        },
      ]);
    },
    remove(messageId) {
      if (!ids.has(messageId)) return;
      update(selected.filter((item) => item.messageId !== messageId));
    },
    clear() {
      if (selected.length === 0) return;
      selected = EMPTY_QUOTE_SELECTIONS;
      ids = new Set();
      emit();
      onChange?.(selected);
    },
  };
}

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

export function SideTaskPanel({
  tabId,
  sessionId,
  parentSessionId,
  parentComposer,
  initialSelectedQuotes,
  onSelectedQuotesChange,
  selectionOwnerKey,
  workspaceCwd,
  title,
  shouldNameFromFirstPrompt,
  initialPrompt,
  createSession,
  onCreated,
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
}: SideTaskPanelProps) {
  if (!sessionId) {
    return (
      <SideTaskCreation
        tabId={tabId}
        parentSessionId={parentSessionId}
        title={title}
        createSession={createSession}
        onCreated={onCreated}
        onTitleChange={onTitleChange}
        onError={onError}
      />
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
      <SideTaskSession
        sessionId={sessionId}
        parentSessionId={parentSessionId}
        parentComposer={parentComposer}
        initialSelectedQuotes={initialSelectedQuotes}
        onSelectedQuotesChange={onSelectedQuotesChange}
        selectionOwnerKey={selectionOwnerKey}
        tabId={tabId}
        title={title}
        shouldNameFromFirstPrompt={shouldNameFromFirstPrompt}
        initialPrompt={initialPrompt}
        workspaceCwd={workspaceCwd}
        onTitleChange={onTitleChange}
        onRightPanelOpen={onRightPanelOpen}
        onArtifactsChange={onArtifactsChange}
        onError={onError}
        sessionWorkflowEnabled={sessionWorkflowEnabled}
        modelManagement={modelManagement}
        unavailableModels={unavailableModels}
        mountUnavailableModelTooltip={mountUnavailableModelTooltip}
        onImageIngestionNotice={onImageIngestionNotice}
        onInitialPromptRefused={onInitialPromptRefused}
      />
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

function SideTaskSession({
  sessionId,
  parentSessionId,
  parentComposer,
  initialSelectedQuotes,
  onSelectedQuotesChange,
  selectionOwnerKey,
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
}: Omit<SideTaskPanelProps, 'createSession' | 'onCreated'>) {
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

  const onSelectedQuotesChangeRef = useRef(onSelectedQuotesChange);
  onSelectedQuotesChangeRef.current = onSelectedQuotesChange;
  const selectionStoreRef = useRef<SideTaskSelectionStore | null>(null);
  if (!selectionStoreRef.current) {
    selectionStoreRef.current = createSideTaskSelectionStore(
      initialSelectedQuotes,
      (quotes) => onSelectedQuotesChangeRef.current?.(quotes),
    );
  }
  const selectionStore = selectionStoreRef.current;
  const selectedQuotes = useSyncExternalStore(
    selectionStore.subscribe,
    selectionStore.getSelected,
    getEmptyQuoteSelections,
  );
  const [batchQuoteNotice, setBatchQuoteNotice] =
    useState<BatchQuoteNotice>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const selectionBarRef = useRef<HTMLDivElement>(null);
  const pendingQuoteFocusRef = useRef<{
    messageId: string;
    index: number;
  } | null>(null);
  const selectionScopeKey = `${parentSessionId}:${sessionId ?? ''}:${tabId}:${workspaceCwd ?? ''}:${selectionOwnerKey ?? ''}`;
  const previousSelectionScopeRef = useRef(selectionScopeKey);
  useEffect(() => {
    if (previousSelectionScopeRef.current === selectionScopeKey) return;
    previousSelectionScopeRef.current = selectionScopeKey;
    selectionStore.clear();
    setBatchQuoteNotice(null);
  }, [selectionScopeKey, selectionStore]);
  useEffect(() => {
    setBatchQuoteNotice(null);
  }, [selectedQuotes]);
  useEffect(() => {
    if (!batchQuoteNotice) return;
    const clearNotice = () => setBatchQuoteNotice(null);
    document.addEventListener('keydown', clearNotice, true);
    document.addEventListener('input', clearNotice, true);
    return () => {
      document.removeEventListener('keydown', clearNotice, true);
      document.removeEventListener('input', clearNotice, true);
    };
  }, [batchQuoteNotice]);
  useEffect(() => {
    const pending = pendingQuoteFocusRef.current;
    if (!pending) return;
    pendingQuoteFocusRef.current = null;
    const removeButtons = selectionBarRef.current
      ? Array.from(
          selectionBarRef.current.querySelectorAll<HTMLButtonElement>(
            '[data-side-task-quote-remove]',
          ),
        )
      : [];
    if (removeButtons.length > 0) {
      removeButtons[Math.min(pending.index, removeButtons.length - 1)]?.focus();
      return;
    }
    const toggles = Array.from(
      panelRef.current?.querySelectorAll<HTMLButtonElement>(
        '[data-side-task-quote-select]',
      ) ?? [],
    );
    const fallback =
      toggles.find(
        (button) => button.dataset.sideTaskQuoteSelect === pending.messageId,
      ) ?? panelRef.current;
    fallback?.focus();
  }, [selectedQuotes]);

  const taskTitle = connection.displayName?.trim() || title;
  const canQuote =
    parentComposer?.enabled &&
    !!parentComposer.editor.current &&
    parentComposer.isCurrent() &&
    connection.status === 'connected' &&
    connection.sessionId === sessionId &&
    connection.workspaceCwd === workspaceCwd &&
    !connection.loadingTranscript &&
    !connection.catchingUp;
  const appendQuotes = useCallback(
    (
      quotes: readonly SideTaskQuoteSelection[],
      batch = false,
    ): QuoteAppendOutcome => {
      if (!canQuote || !parentComposer?.enabled) return 'unavailable';
      const editor = parentComposer.editor.current;
      if (!parentComposer.isCurrent() || !editor?.insertText)
        return 'unavailable';
      if (editor.isShellMode()) return 'command';
      const draft = editor.getText();
      if (isCommandPrefix(draft)) return 'command';
      const source = t('sideTask.quoteSource', {
        title: taskTitle.replace(/\s+/g, ' '),
      });
      const quoted = quotes
        .map(({ answer }) =>
          formatReplyQuoteBodyAsBlockquote(`${source}\n${answer}`),
        )
        .join('\n\n');
      const insertion = `${draft ? '\n\n' : ''}${quoted}\n\n`;
      if (
        batch &&
        exceedsExpandedPromptLength(draft + insertion, MAX_QUOTED_PROMPT_LENGTH)
      )
        return 'oversized';
      editor.insertText(insertion, {
        position: 'end',
        suppressSessionSuggestion: true,
      });
      const focus = () => {
        if (
          parentComposer.isCurrent() &&
          parentComposer.editor.current === editor
        )
          editor.focus();
      };
      parentComposer.reveal?.(focus);
      requestAnimationFrame(focus);
      return 'inserted';
    },
    [canQuote, parentComposer, taskTitle, t],
  );
  const quoteToMain = useCallback(
    (answer: string): SideTaskQuoteResult => {
      const outcome = appendQuotes([{ messageId: 'single', answer }]);
      return outcome === 'oversized' ? 'unavailable' : outcome;
    },
    [appendQuotes],
  );
  const appendSelectedQuotes = () => {
    if (!selectedQuotes.length) return;
    const outcome = appendQuotes(selectedQuotes, true);
    if (outcome === 'inserted') {
      selectionStore.clear();
      setBatchQuoteNotice(null);
      return;
    }
    setBatchQuoteNotice(
      outcome === 'command'
        ? 'command'
        : outcome === 'oversized'
          ? 'oversized'
          : null,
    );
  };
  const removeSelectedQuote = (
    quote: StoredSideTaskQuoteSelection,
    index: number,
  ) => {
    pendingQuoteFocusRef.current = {
      messageId: quote.messageId,
      index,
    };
    selectionStore.remove(quote.messageId);
    setBatchQuoteNotice(null);
  };
  const clearSelectedQuotes = () => {
    const first = selectedQuotes[0];
    if (first) {
      pendingQuoteFocusRef.current = {
        messageId: first.messageId,
        index: 0,
      };
    }
    selectionStore.clear();
    setBatchQuoteNotice(null);
  };

  if (!connection.sessionId) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner />
      </div>
    );
  }
  return (
    <SideTaskQuoteContext.Provider value={canQuote ? quoteToMain : undefined}>
      <SideTaskQuoteSelectionContext.Provider
        value={
          canQuote || selectedQuotes.length > 0 ? selectionStore : undefined
        }
      >
        <div
          ref={panelRef}
          tabIndex={-1}
          data-side-task-panel-root=""
          className="flex h-full min-h-0 flex-col focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <div className="min-h-0 flex-1">
            <ChatPane
              title={taskTitle}
              workspaceCwd={workspaceCwd}
              onError={onError}
              onImageIngestionNotice={onImageIngestionNotice}
              embedded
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
          </div>
          {selectedQuotes.length > 0 && (
            <div
              ref={selectionBarRef}
              className="order-first flex shrink-0 flex-wrap items-center gap-2 border-b border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-side-task-quote-selection=""
            >
              <ol
                className="flex max-h-40 min-w-0 max-w-full flex-1 flex-wrap gap-x-3 gap-y-1 overflow-y-auto"
                aria-label={t('sideTask.selectedQuotes', {
                  count: selectedQuotes.length,
                })}
                data-side-task-quote-order=""
              >
                {selectedQuotes.map((quote, index) => (
                  <li
                    key={quote.messageId}
                    className="flex min-w-0 max-w-full items-center gap-1"
                  >
                    <span className="max-w-48 truncate">
                      {index + 1}. {quote.preview}
                    </span>
                    <button
                      type="button"
                      className="inline-flex min-h-8 min-w-8 shrink-0 items-center justify-center rounded px-1 text-muted-foreground hover:bg-secondary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [@media(any-pointer:coarse)]:min-h-9 [@media(any-pointer:coarse)]:min-w-9"
                      aria-label={`${t('sideTask.removeQuoteSelection')} ${index + 1}`}
                      data-side-task-quote-remove={quote.messageId}
                      onClick={() => removeSelectedQuote(quote, index)}
                    >
                      ×
                    </button>
                  </li>
                ))}
              </ol>
              <div className="ms-auto flex shrink-0 items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="min-h-8 [@media(any-pointer:coarse)]:min-h-9"
                  data-side-task-quote-append=""
                  disabled={!canQuote}
                  onClick={appendSelectedQuotes}
                >
                  {t('sideTask.appendSelectedQuotes')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-h-8 [@media(any-pointer:coarse)]:min-h-9"
                  aria-label={t('sideTask.clearQuoteSelection')}
                  onClick={clearSelectedQuotes}
                >
                  {t('sideTask.clearQuoteSelection')}
                </Button>
              </div>
              {batchQuoteNotice && (
                <span
                  role="status"
                  className="w-full text-destructive"
                  data-batch-quote-notice=""
                >
                  {batchQuoteNotice === 'command'
                    ? t('sideTask.quoteBlocked')
                    : t('sideTask.quoteBatchTooLong')}
                </span>
              )}
            </div>
          )}
        </div>
      </SideTaskQuoteSelectionContext.Provider>
    </SideTaskQuoteContext.Provider>
  );
}
