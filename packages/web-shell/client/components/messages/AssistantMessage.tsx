import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useContext,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from 'react';
import {
  CheckSquareIcon,
  LightbulbIcon,
  SplitIcon,
  SquareIcon,
  ThumbsDownIcon,
  ThumbsUpIcon,
} from 'lucide-react';
import { Markdown } from './Markdown';
import { SelectionCopyMenu } from './SelectionCopyMenu';
import { SideTaskQuoteButton } from './SideTaskQuoteButton';
import { SideTaskQuoteSelectionContext } from '../reply-quote-bridge';
import type { ReplyQuote } from '../../utils/reply-quote';
import { ThinkingBody, useThinkingBodyRewrite } from './ThinkingBody';
import { getShadowAwareActiveElement, isFocusUnclaimed } from '../../utils/dom';
import { TurnSources } from '../sources/TurnSources';
import {
  useWebShellCustomization,
  type WebShellAssistantFeedbackRating,
  type WebShellAssistantTurnFooterRenderInfo,
  type WebShellSource,
} from '../../customization';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
} from '../../transcriptRenderMode';
import { formatTimestamp } from '../MessageTimestamp';
import {
  warnClipboardWriteFailure,
  writeClipboardText,
} from '../../utils/clipboard';
import { useCopiedFlash } from '../../hooks/useCopiedFlash';
import { getSelectedReplyText } from '../../utils/selectionClipboard';
import type {
  DaemonSessionGenerationEvent,
  QwenAgentMessageMeta,
} from '@qwen-code/sdk/daemon';
import type { DaemonMessageAuthor } from '../../adapters/messageTypes';
import { TrajectoryLink } from '../../trajectory/TrajectoryLink';
import { AuthorAvatar } from './AuthorAvatar';
import { SquadTag } from './squad-tag';
import { AgentMessageDetails, isBlankAgentText } from './agent-message-details';
import { Button } from '../ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './AssistantMessage.module.css';
import { HookStatistics } from './HookStatistics';
import type { HookStatisticsTurn } from './hook-statistics-context';
import { ReadAloudButton } from '../../read-aloud/ReadAloudButton';

const subscribeNoSideTaskQuoteSelection = () => () => {};
const getNoSideTaskQuoteSelection = () => false;

export interface AssistantMessageProps {
  sourceRecordIds?: readonly string[];
  segmentId?: string;
  hookTurn?: HookStatisticsTurn;
  /** Stable message identity; read-aloud playback is keyed by it. */
  messageId?: string;
  /** Owning transcript key that qualifies the per-session message id. */
  sessionKey?: string;
  content: string;
  author?: DaemonMessageAuthor;
  /** A workspace agent's reply: its run status, error, steps and tokens. */
  agentMessage?: QwenAgentMessageMeta;
  isStreaming?: boolean;
  timestamp?: number;
  onBranchSession?: () => void | Promise<void>;
  showFooterActions?: boolean;
  footerAlwaysVisible?: boolean;
  showBranchAction?: boolean;
  /** Satisfied / not-satisfied marks are only offered when this is set. */
  showAssistantFeedback?: boolean;
  assistantFeedbackRating?: WebShellAssistantFeedbackRating;
  onAssistantFeedbackRate?: (
    rating: WebShellAssistantFeedbackRating | null,
  ) => void;
  isLocateFlashing?: boolean;
  customFooterInfo?: WebShellAssistantTurnFooterRenderInfo;
  turnSources?: readonly WebShellSource[];
  onSourceOpen?: (source: WebShellSource) => void;
  displayContent?: string;
  copySource?: RefObject<HTMLDivElement | null>;
  onQuoteReply?: (quote: ReplyQuote) => void;
}

export const AssistantMessage = memo(function AssistantMessage({
  sourceRecordIds,
  segmentId,
  hookTurn,
  messageId,
  sessionKey,
  content,
  author,
  agentMessage,
  isStreaming,
  timestamp,
  onBranchSession,
  showFooterActions = false,
  footerAlwaysVisible = false,
  showBranchAction = false,
  showAssistantFeedback = false,
  assistantFeedbackRating,
  onAssistantFeedbackRate,
  isLocateFlashing = false,
  customFooterInfo,
  turnSources,
  onSourceOpen,
  displayContent = content,
  copySource,
  onQuoteReply,
}: AssistantMessageProps) {
  const { t } = useI18n();
  const renderMode = useTranscriptRenderMode();
  const quoteSelection = useContext(SideTaskQuoteSelectionContext);
  const quoteSelectionMessageId = messageId ?? '';
  const quoteSelected = useSyncExternalStore(
    quoteSelection?.subscribe ?? subscribeNoSideTaskQuoteSelection,
    () => quoteSelection?.isSelected(quoteSelectionMessageId) ?? false,
    getNoSideTaskQuoteSelection,
  );
  const documentMode = renderMode === 'document';
  const { renderAssistantTurnFooter } = useWebShellCustomization();
  const contentRef = useRef<HTMLDivElement>(null);
  const [copied, flashCopied] = useCopiedFlash();
  const [markdownCopied, flashMarkdownCopied] = useCopiedFlash();
  const [branchPending, setBranchPending] = useState(false);
  // An agent reply of only whitespace or invisible characters (a leader's
  // U+200B, recorded before the daemon classified it) shows no bubble text;
  // a squad leader's such reply is its `no_action` line.
  const blankAgentReply =
    agentMessage?.kind === 'agent_message' &&
    !isStreaming &&
    isBlankAgentText(content);
  const showFooter =
    !!content &&
    !blankAgentReply &&
    !isStreaming &&
    (showFooterActions ||
      hookTurn !== undefined ||
      (turnSources?.length ?? 0) > 0) &&
    !documentMode;
  const inlineHookFooter =
    showFooter &&
    !showFooterActions &&
    !turnSources?.length &&
    !footerAlwaysVisible;
  const customFooter = useMemo(
    () =>
      customFooterInfo
        ? renderAssistantTurnFooter?.(customFooterInfo)
        : undefined,
    [customFooterInfo, renderAssistantTurnFooter],
  );
  const handleBranch = useCallback(async () => {
    if (!onBranchSession || branchPending) return;
    setBranchPending(true);
    try {
      await onBranchSession();
    } catch {
      // host owns error surfacing
    } finally {
      setBranchPending(false);
    }
  }, [branchPending, onBranchSession]);
  const handleCopy = useCallback(
    (format: 'text' | 'markdown') => {
      let value = content;
      if (format === 'text') {
        const body = (copySource ?? contentRef).current;
        if (!body) return;
        const range = body.ownerDocument.createRange();
        range.selectNodeContents(body);
        const extracted = getSelectedReplyText(body, range);
        value = extracted && extracted.trim() ? extracted : content;
      }
      void writeClipboardText(value)
        .then(format === 'text' ? flashCopied : flashMarkdownCopied)
        .catch(warnClipboardWriteFailure);
    },
    [content, copySource, flashCopied, flashMarkdownCopied],
  );
  // Clicking the lit icon clears the mark; clicking the other one switches it.
  const handleFeedback = useCallback(
    (
      rating: WebShellAssistantFeedbackRating,
      event: ReactMouseEvent<HTMLButtonElement>,
    ) => {
      if (!onAssistantFeedbackRate) return;
      onAssistantFeedbackRate(
        assistantFeedbackRating === rating ? null : rating,
      );
      // A pointer click leaves the button focused, and the row's
      // `:focus-within` rule would then pin this hover-only row open after the
      // pointer leaves. Keyboard activation reports detail 0, so it keeps focus
      // and the row stays reachable from the keyboard.
      if (event.detail > 0) event.currentTarget.blur();
    },
    [assistantFeedbackRating, onAssistantFeedbackRate],
  );
  const feedbackButtonClass = useCallback(
    (rating: WebShellAssistantFeedbackRating) => {
      const activeClass =
        rating === 'up'
          ? styles.feedbackButtonActiveUp
          : styles.feedbackButtonActiveDown;
      return `${styles.copyButton} ${styles.feedbackButton}${
        assistantFeedbackRating === rating ? ` ${activeClass}` : ''
      }`;
    },
    [assistantFeedbackRating],
  );
  const squadName =
    agentMessage?.kind === 'agent_message'
      ? agentMessage.author?.squadName
      : undefined;
  // The squad shown beside the author: the one it leads, or the one whose
  // leader it answered as a member. Only the leader's counts for no_action.
  const squadLabel =
    squadName ??
    (agentMessage?.kind === 'agent_message'
      ? agentMessage.author?.memberSquadName
      : undefined);
  if (
    agentMessage?.kind === 'agent_message' &&
    (agentMessage.squadOutcome === 'no_action' ||
      (blankAgentReply &&
        !!squadName &&
        (agentMessage.status ?? 'completed') === 'completed'))
  ) {
    // A squad leader that decided nothing was needed: one muted line, not a
    // message: the squad's tag, then a plain sentence. The sentence is in the
    // main dictionary so exported transcripts can show it (the collaboration
    // dictionary is stubbed there).
    const noActionKey = 'agentMessage.noAction';
    const noActionLabel = t(noActionKey, {
      name: author?.name ?? agentMessage.author?.name ?? '',
    }).trim();
    return (
      <div
        className={styles.squadNoAction}
        data-squad-outcome="no_action"
        role="note"
      >
        {squadName && <SquadTag name={squadName} />}
        <span className={styles.squadNoActionText}>
          {noActionLabel === noActionKey ? '—' : noActionLabel}
        </span>
      </div>
    );
  }
  return (
    <div
      className={`${styles.message}${inlineHookFooter ? ` ${styles.messageWithInlineHook}` : ''}`}
    >
      {author && (
        <div className={styles.author}>
          <AuthorAvatar name={author.name} color={author.color} />
          <span className={styles.authorName}>{author.name}</span>
          {squadLabel && <SquadTag name={squadLabel} />}
        </div>
      )}
      {content && !blankAgentReply && (
        <div
          ref={contentRef}
          data-assistant-body={documentMode ? undefined : ''}
          className={`${styles.content}${
            isLocateFlashing ? ` ${flashStyles.flash}` : ''
          }`}
        >
          <SelectionCopyMenu
            className={styles.contentBody}
            content={displayContent}
            enabled={renderMode === 'interactive' && !isStreaming}
            messageId={messageId}
            recordId={sourceRecordIds?.[0]}
            onQuote={onQuoteReply}
          >
            <Markdown
              content={displayContent}
              source="assistant"
              isStreaming={isStreaming}
            />
          </SelectionCopyMenu>
        </div>
      )}
      {agentMessage?.kind === 'agent_message' && (
        <AgentMessageDetails meta={agentMessage} />
      )}
      {customFooter && (
        <div className={styles.customFooter}>{customFooter}</div>
      )}
      {showFooter && (
        <TooltipProvider delayDuration={300} disableHoverableContent>
          <div
            className={`${styles.messageFooter}${footerAlwaysVisible ? ` ${styles.messageFooterVisible}` : ''}`}
            data-web-shell-message-footer=""
            data-inline-hook-footer={inlineHookFooter ? '' : undefined}
          >
            {showFooterActions && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={styles.copyButton}
                      aria-label={t('assistant.copyContent')}
                      onClick={() => handleCopy('text')}
                    >
                      {copied ? <CheckIcon /> : <CopyIcon />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.copyContent')}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={styles.copyButton}
                      aria-label={t('assistant.copyMarkdownSource')}
                      onClick={() => handleCopy('markdown')}
                    >
                      {markdownCopied ? <CheckIcon /> : <MarkdownIcon />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.copyMarkdownSource')}
                  </TooltipContent>
                </Tooltip>
                {renderMode === 'interactive' &&
                  !agentMessage &&
                  !isBlankAgentText(displayContent) && (
                    <SideTaskQuoteButton content={displayContent} />
                  )}
                {import.meta.env.MODE !== 'transcript' &&
                  quoteSelection &&
                  renderMode === 'interactive' &&
                  !agentMessage &&
                  !isBlankAgentText(displayContent) &&
                  messageId && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          className={`${styles.copyButton} ${styles.quoteButton}`}
                          aria-label={
                            quoteSelected
                              ? t('sideTask.removeQuoteSelection')
                              : t('sideTask.selectQuote')
                          }
                          aria-pressed={quoteSelected}
                          data-side-task-quote-select={messageId}
                          onClick={() =>
                            quoteSelection.toggle({
                              messageId,
                              answer: displayContent,
                            })
                          }
                        >
                          {quoteSelected ? (
                            <CheckSquareIcon aria-hidden="true" />
                          ) : (
                            <SquareIcon aria-hidden="true" />
                          )}
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top" variant="black">
                        {quoteSelected
                          ? t('sideTask.removeQuoteSelection')
                          : t('sideTask.selectQuote')}
                      </TooltipContent>
                    </Tooltip>
                  )}
                <ReadAloudButton
                  content={displayContent}
                  messageId={messageId}
                  sessionKey={sessionKey}
                  className={`${styles.copyButton} ${styles.readAloudButton}`}
                  activeClassName={styles.readAloudButtonActive}
                  errorClassName={styles.readAloudError}
                />
              </>
            )}
            {showFooterActions && showAssistantFeedback && (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={feedbackButtonClass('up')}
                      aria-label={t('assistant.satisfied')}
                      aria-pressed={assistantFeedbackRating === 'up'}
                      onClick={(event) => handleFeedback('up', event)}
                    >
                      <ThumbsUpIcon />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.satisfied')}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={feedbackButtonClass('down')}
                      aria-label={t('assistant.dissatisfied')}
                      aria-pressed={assistantFeedbackRating === 'down'}
                      onClick={(event) => handleFeedback('down', event)}
                    >
                      <ThumbsDownIcon />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top" variant="black">
                    {t('assistant.dissatisfied')}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
            {showFooterActions && (sourceRecordIds?.length ?? 0) > 0 && (
              <TrajectoryLink
                target={{
                  records: sourceRecordIds ?? [],
                  ...(segmentId ? { segmentId } : {}),
                }}
                className={styles.copyButton}
              />
            )}
            {showFooterActions && showBranchAction && onBranchSession && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={`${styles.copyButton} ${styles.branchButton}`}
                    aria-label={t('assistant.branch')}
                    disabled={branchPending}
                    onClick={() => void handleBranch()}
                  >
                    <SplitIcon aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" variant="black">
                  {t('assistant.branch')}
                </TooltipContent>
              </Tooltip>
            )}
            {hookTurn && <HookStatistics turn={hookTurn} />}
            {turnSources?.length ? (
              <TurnSources sources={turnSources} onOpen={onSourceOpen} />
            ) : null}
            {showFooterActions && timestamp !== undefined && (
              <span
                className={styles.footerTime}
                data-web-shell-message-footer-time=""
                aria-hidden="true"
              >
                {formatTimestamp(timestamp)}
              </span>
            )}
          </div>
        </TooltipProvider>
      )}
    </div>
  );
});

function CopyIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M5.2 4.4V3.2c0-.7.5-1.2 1.2-1.2h5.4c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2h-1.2"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.3"
      />
      <rect
        x="3"
        y="5.2"
        width="7.8"
        height="7.8"
        rx="1.2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

function MarkdownIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1" y="3" width="14" height="10" rx="1.2" />
      <path d="M3.5 10V6l2 2 2-2v4M11 6v4m-1.5-1.5L11 10l1.5-1.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="m3.5 8.3 3 3L12.8 5"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.6"
      />
    </svg>
  );
}

interface ThinkingMessageProps {
  content: string;
  author?: DaemonMessageAuthor;
  isStreaming?: boolean;
  /** A subagent's thought, drawn outside its tool card. */
  fromSubagent?: boolean;
  timestamp?: number;
  isLocateFlashing?: boolean;
  generateContent?: SessionContentGenerator;
}

export type SessionContentGenerator = (
  prompt: string,
  opts?: { signal?: AbortSignal },
) => AsyncGenerator<DaemonSessionGenerationEvent>;

interface ThinkingTranslation {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
}

const thinkingTranslationCache = new Map<string, ThinkingTranslation>();
const THINKING_TRANSLATION_CACHE_MAX_ENTRIES = 200;

function cacheThinkingTranslation(
  key: string,
  translation: ThinkingTranslation,
): void {
  thinkingTranslationCache.delete(key);
  thinkingTranslationCache.set(key, translation);
  if (thinkingTranslationCache.size <= THINKING_TRANSLATION_CACHE_MAX_ENTRIES) {
    return;
  }
  const oldestKey = thinkingTranslationCache.keys().next().value;
  if (oldestKey !== undefined) thinkingTranslationCache.delete(oldestKey);
}

interface ThinkingSummaryHeaderProps {
  thinkingActive: boolean;
  thinkingExpanded: boolean;
  documentMode: boolean;
  /** Pre-localized running/done label, including the elapsed duration. */
  summaryText: string;
  /** Whose thought this is, in a transcript with several agents. */
  authorName?: string;
  /**
   * Thought content for the zh-CN translate button. Omitted while streaming —
   * the button is hidden then — so streamed content growth does not defeat the
   * summary header's memo boundary.
   */
  translateContent?: string;
  showTranslateButton: boolean;
  hideTranslateWhenClosed: boolean;
  generateContent?: SessionContentGenerator;
  onToggle: () => void;
}

/**
 * Collapsed thinking row: label, elapsed duration, and the streaming shine.
 * Memoized so streamed thought deltas re-render only the expanded body (or
 * nothing when collapsed) instead of this header on every chunk.
 */
const ThinkingSummaryHeader = memo(function ThinkingSummaryHeader({
  thinkingActive,
  thinkingExpanded,
  documentMode,
  summaryText,
  authorName,
  translateContent,
  showTranslateButton,
  hideTranslateWhenClosed,
  generateContent,
  onToggle,
}: ThinkingSummaryHeaderProps) {
  const { t } = useI18n();
  const summaryRef = useRef<HTMLButtonElement>(null);
  return (
    <div
      className={`${styles.thinkingHeader}${
        thinkingExpanded ? ` ${styles.thinkingHeaderExpanded}` : ''
      }`}
      onClick={(event) => {
        if (
          !documentMode &&
          event.currentTarget.contains(event.target as Node)
        ) {
          onToggle();
        }
      }}
    >
      <button
        ref={summaryRef}
        type="button"
        disabled={documentMode}
        tabIndex={documentMode ? -1 : undefined}
        className={styles.thinkingSummary}
        aria-expanded={documentMode ? undefined : thinkingExpanded}
        title={
          documentMode
            ? undefined
            : thinkingExpanded
              ? t('thinking.collapse')
              : t('thinking.expand')
        }
      >
        <span className={styles.thinkingSummaryIcon} aria-hidden="true">
          <ThinkingDoneIcon />
        </span>
        {authorName && (
          <span className={styles.thinkingAuthor}>{authorName}</span>
        )}
        <span
          className={
            thinkingActive
              ? `${styles.thinkingSummaryText} ${styles.thinkingSummaryTextActive}`
              : styles.thinkingSummaryText
          }
        >
          {summaryText}
        </span>
      </button>
      {showTranslateButton &&
        translateContent !== undefined &&
        generateContent && (
          <ThinkingTranslateButton
            content={translateContent}
            generateContent={generateContent}
            className={styles.translateButton}
            hideWhenClosed={hideTranslateWhenClosed}
            fallbackFocusRef={summaryRef}
          />
        )}
      <span
        className={
          thinkingExpanded
            ? styles.thinkingChevronDown
            : styles.thinkingChevronRight
        }
        data-web-shell-thinking-chevron=""
        aria-hidden="true"
      />
    </div>
  );
});

export const ThinkingMessage = memo(function ThinkingMessage({
  content,
  author,
  isStreaming,
  fromSubagent,
  timestamp,
  isLocateFlashing = false,
  generateContent,
}: ThinkingMessageProps) {
  const { language, t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const [thinkingExpanded, setThinkingExpanded] = useState(false);
  const [rewritten, onRewrittenChange] = useThinkingBodyRewrite(content);
  const showThinking = documentMode ? documentExpanded : thinkingExpanded;
  const thinkingActive = isStreaming === true;
  const startTimeRef = useRef(timestamp ?? Date.now());
  const sawActiveRef = useRef(thinkingActive);
  const [now, setNow] = useState(() => Date.now());
  const [finishedAt, setFinishedAt] = useState<number | null>(null);
  // `content` grows on every streamed chunk; keying on the boolean instead of
  // the string keeps the timer effect from tearing down and re-creating the
  // interval per chunk, while still starting once content first appears.
  const hasContent = Boolean(content);

  useEffect(() => {
    if (!hasContent || !thinkingActive) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [hasContent, thinkingActive]);

  useEffect(() => {
    if (!content) return;
    if (thinkingActive) {
      sawActiveRef.current = true;
      setFinishedAt(null);
      return;
    }
    if (sawActiveRef.current && finishedAt === null) {
      setFinishedAt(Date.now());
    }
  }, [content, finishedAt, thinkingActive]);

  const thinkingDurationMs =
    thinkingActive || finishedAt !== null
      ? (thinkingActive ? now : finishedAt!) - startTimeRef.current
      : undefined;
  const thinkingSummaryKey = getThinkingSummaryKey({
    isStreaming,
    durationMs: thinkingDurationMs,
  });
  const thinkingDuration =
    thinkingDurationMs !== undefined
      ? formatThinkingDuration(thinkingDurationMs)
      : '';

  const handleToggle = useCallback(() => {
    if (!documentMode) setThinkingExpanded((v) => !v);
  }, [documentMode]);

  const summaryText = t(
    thinkingSummaryKey,
    thinkingDuration ? { duration: thinkingDuration } : {},
  );

  return (
    <div
      className={`${styles.message}${
        isLocateFlashing ? ` ${flashStyles.flash}` : ''
      }`}
    >
      {content && (
        <div className={styles.thinking}>
          <div className={styles.thinkingBody}>
            <ThinkingSummaryHeader
              thinkingActive={thinkingActive}
              thinkingExpanded={showThinking}
              documentMode={documentMode}
              summaryText={summaryText}
              authorName={author?.name}
              translateContent={thinkingActive ? undefined : content}
              showTranslateButton={
                !documentMode &&
                (language === 'zh-CN' ||
                  language === 'zh-TW' ||
                  language === 'ar' ||
                  language === 'ja') &&
                !thinkingActive &&
                generateContent !== undefined
              }
              hideTranslateWhenClosed={!fromSubagent && rewritten}
              generateContent={generateContent}
              onToggle={handleToggle}
            />
            {showThinking && (
              <div className={styles.thinkingExpandedClip}>
                <div className={styles.thinkingExpandedInner}>
                  <div className={styles.thinkingExpandedWrap}>
                    <ThinkingBody
                      content={content}
                      isStreaming={isStreaming}
                      fromSubagent={fromSubagent}
                      onRewrittenChange={onRewrittenChange}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

interface ThinkingTranslateButtonProps {
  content: string;
  generateContent?: SessionContentGenerator;
  className?: string;
  mode?: 'translate' | 'explain-shell';
  hideWhenClosed?: boolean;
  fallbackFocusRef?: RefObject<HTMLButtonElement | null>;
}

export function ThinkingTranslateButton({
  content,
  generateContent,
  className,
  mode = 'translate',
  hideWhenClosed,
  fallbackFocusRef,
}: ThinkingTranslateButtonProps) {
  const { language, t } = useI18n();
  const [translationOpen, setTranslationOpen] = useState(false);
  const [translation, setTranslation] = useState<ThinkingTranslation>();
  const [translationLoading, setTranslationLoading] = useState(false);
  const [translationThinking, setTranslationThinking] = useState(false);
  const [translationError, setTranslationError] = useState(false);
  const translationAbortRef = useRef<AbortController | undefined>(undefined);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const setTriggerRef = useCallback(
    (node: HTMLButtonElement | null) => {
      const previous = triggerRef.current;
      // A rewrite can remove the focused trigger after its popover has closed.
      if (
        !node &&
        previous &&
        getShadowAwareActiveElement(previous) === previous
      ) {
        fallbackFocusRef?.current?.focus({ preventScroll: true });
      }
      triggerRef.current = node;
    },
    [fallbackFocusRef],
  );

  useEffect(
    () => () => {
      translationAbortRef.current?.abort();
    },
    [],
  );

  const translate = useCallback(
    async (force = false) => {
      if (!generateContent || (translationLoading && !force)) return;
      const cacheKey = `${mode}:${language}:${content}`;
      const cached = thinkingTranslationCache.get(cacheKey);
      if (cached && !force) {
        cacheThinkingTranslation(cacheKey, cached);
        setTranslation(cached);
        return;
      }

      if (force) thinkingTranslationCache.delete(cacheKey);
      translationAbortRef.current?.abort();
      const controller = new AbortController();
      translationAbortRef.current = controller;
      setTranslation({ text: '' });
      setTranslationThinking(false);
      setTranslationError(false);
      setTranslationLoading(true);
      let text = '';
      let completed = false;
      try {
        const targetLanguage =
          language === 'zh-TW'
            ? 'Traditional Chinese'
            : language === 'zh-CN'
              ? 'Simplified Chinese'
              : language === 'ar'
                ? 'Arabic'
                : language === 'ja'
                  ? 'Japanese'
                  : 'English';
        const prompt =
          mode === 'explain-shell'
            ? `Explain the following shell command in ${targetLanguage}. Describe what it does and call out any notable risks. Be concise and output only the explanation.\n\n\`\`\`shell\n${content}\n\`\`\``
            : `Translate the following model reasoning into ${targetLanguage}. Preserve its meaning and Markdown formatting. Output only the translation.\n\n${content}`;
        for await (const event of generateContent(prompt, {
          signal: controller.signal,
        })) {
          if (translationAbortRef.current !== controller) return;
          if (event.type === 'thinking') {
            setTranslationThinking(true);
          } else if (event.type === 'delta') {
            setTranslationThinking(false);
            text += event.text;
            setTranslation({ text });
          } else if (event.type === 'done') {
            if (!text.trim()) throw new Error('Translation was empty');
            completed = true;
            const result = {
              text,
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
            };
            cacheThinkingTranslation(cacheKey, result);
            setTranslation(result);
          } else if (event.type === 'error') {
            throw new Error(event.message);
          }
        }
        if (!completed) throw new Error('Translation stream ended early');
      } catch {
        if (!controller.signal.aborted) setTranslationError(true);
      } finally {
        if (translationAbortRef.current === controller) {
          translationAbortRef.current = undefined;
          setTranslationThinking(false);
          setTranslationLoading(false);
        }
      }
    },
    [content, generateContent, language, mode, translationLoading],
  );

  const handleTranslationOpenChange = useCallback(
    (open: boolean) => {
      setTranslationOpen(open);
      if (open) void translate();
    },
    [translate],
  );

  const handleCancelOrCloseTranslation = useCallback(() => {
    const controller = translationAbortRef.current;
    translationAbortRef.current = undefined;
    controller?.abort();
    setTranslationThinking(false);
    setTranslationLoading(false);
    setTranslationOpen(false);
  }, []);

  const hidden = hideWhenClosed && !translationOpen;
  useEffect(() => {
    if (hidden && translationAbortRef.current) handleCancelOrCloseTranslation();
  }, [hidden, handleCancelOrCloseTranslation]);

  if (hidden) return null;

  return (
    <Popover open={translationOpen} onOpenChange={handleTranslationOpenChange}>
      <PopoverTrigger asChild>
        <button
          ref={setTriggerRef}
          type="button"
          className={className}
          data-web-shell-thinking-translate={
            mode === 'translate' ? '' : undefined
          }
          title={t(
            mode === 'explain-shell'
              ? 'approval.explain'
              : 'thinking.translate',
          )}
          data-approval-shortcuts-ignore={
            mode === 'explain-shell' && translationOpen ? '' : undefined
          }
          onClick={(event) => event.stopPropagation()}
        >
          {mode === 'explain-shell' && <LightbulbIcon aria-hidden="true" />}
          {t(
            mode === 'explain-shell'
              ? 'approval.explain'
              : 'thinking.translate',
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        onCloseAutoFocus={(event) => {
          const fallback = fallbackFocusRef?.current;
          if (
            hideWhenClosed &&
            fallback &&
            isFocusUnclaimed(fallback.getRootNode())
          ) {
            event.preventDefault();
            fallback.focus({ preventScroll: true });
          }
        }}
        // A width utility lets tailwind-merge drop PopoverContent's default w-72;
        // a CSS-module width ties on specificity and loses when utilities load later.
        className={`${styles.translationPopover} w-[min(480px,calc(100vw-32px))]`}
        data-approval-shortcuts-ignore={
          mode === 'explain-shell' ? '' : undefined
        }
      >
        <div className={styles.translationTitle}>
          {t(
            mode === 'explain-shell'
              ? 'approval.explanation'
              : 'thinking.translation',
          )}
        </div>
        {translationError ? (
          <div className={styles.translationError}>
            {t(
              mode === 'explain-shell'
                ? 'approval.explanationFailed'
                : 'thinking.translationFailed',
            )}
          </div>
        ) : translation?.text ? (
          <div
            className={`${styles.thinkingExpandedWrap} ${styles.translationContent}`}
          >
            <Markdown
              content={translation.text}
              source={mode === 'explain-shell' ? 'assistant' : 'thinking'}
              isStreaming={translationLoading}
            />
          </div>
        ) : (
          <div className={styles.translationPending}>
            {t(
              translationThinking
                ? mode === 'explain-shell'
                  ? 'approval.explanationThinking'
                  : 'thinking.translationThinking'
                : mode === 'explain-shell'
                  ? 'approval.explaining'
                  : 'thinking.translating',
            )}
          </div>
        )}
        <div className={styles.translationFooter}>
          <div className={styles.translationUsage}>
            {!translationLoading && translation?.text && (
              <>
                <span>
                  {t('thinking.inputTokens', {
                    count: translation.inputTokens ?? '--',
                  })}
                </span>
                <span>
                  {t('thinking.outputTokens', {
                    count: translation.outputTokens ?? '--',
                  })}
                </span>
              </>
            )}
          </div>
          <div className={styles.translationActions}>
            <Button
              type="button"
              variant="outline"
              size="xs"
              onClick={() => void translate(true)}
            >
              {t(
                mode === 'explain-shell'
                  ? 'approval.reExplain'
                  : 'thinking.retranslate',
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={
                !translationLoading && !translation?.text && !translationError
              }
              onClick={handleCancelOrCloseTranslation}
            >
              {t(
                translationLoading
                  ? 'thinking.cancelTranslation'
                  : 'thinking.closeTranslation',
              )}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}

export function getThinkingSummaryKey({
  isStreaming,
  durationMs,
}: {
  isStreaming?: boolean;
  durationMs?: number;
}): 'thinking.running' | 'thinking.done' | 'thinking.doneBriefly' {
  if (isStreaming) return 'thinking.running';
  return durationMs !== undefined && durationMs < 1_000
    ? 'thinking.doneBriefly'
    : 'thinking.done';
}

export function formatThinkingDuration(ms: number): string {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return sec > 0 ? `${min}m ${sec}s` : `${min}m`;
}

export function ThinkingDoneIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 18 18"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M7.2 15.2h4"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <path
        d="M6.5 13.1h5.4"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
      />
      <path
        d="M9.1 2.8c-3 0-5.1 2.3-5.1 5 0 1.7.8 3.1 2.1 4 .5.4.8.8.8 1.4h4.5c0-.6.3-1 .8-1.4 1.3-.9 2.1-2.3 2.1-4 0-.8-.2-1.6-.6-2.3"
        stroke="currentColor"
        strokeWidth="1.45"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M13.2 1.8 14 3.6l1.8.8-1.8.8-.8 1.8-.8-1.8-1.8-.8 1.8-.8.8-1.8Z"
        fill="currentColor"
      />
    </svg>
  );
}
