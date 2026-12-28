import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { CalendarClockIcon, GitBranchIcon } from 'lucide-react';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '../ui/tooltip';
import { FileTypeIcon } from '../FileTypeIcon';
import { FileAttachmentContent } from '../FileAttachmentContent';
import { describeCron } from '../dialogs/scheduledTasksSchedule';
import {
  getComposerTagDisplay,
  getComposerTagIconUrl,
  getComposerTagLabel,
  getComposerTagValue,
  getComposerTagViewModel,
  isBuiltinComposerTagIconUrl,
  isPreviewableFileComposerTag,
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from '../../utils/composerTag';
import {
  isAutomaticTriggerSource,
  isDetailFreeAutomaticEcho,
} from '../../utils/automatic-trigger';
import type {
  DaemonInputAnnotation,
  DaemonInputSourceAnnotation,
  SessionMessageTarget,
} from '@qwen-code/sdk/daemon';
import { isSafeImageSrc } from './Markdown';
import { LinkifiedText } from './LinkifiedText';
import { SelectionCopyMenu } from './SelectionCopyMenu';
import { useWebShellCustomization } from '../../customization';
import type {
  ComposerTagClickHandler,
  ComposerTagRenderer,
  WebShellComposerTag,
  WebShellComposerTagIconMap,
} from '../../customization';
import type {
  AttachmentPreviewRequest,
  DaemonMessageAuthor,
} from '../../adapters/messageTypes';
import { AuthorAvatar } from './AuthorAvatar';
import { AutofixPrCommandMessage } from './AutofixPrCommandMessage';
import { parseAutofixPrCommand } from './autofix-pr-command';
import type { ImageTabSource } from '../artifacts/ArtifactPanel';
import { useI18n } from '../../i18n';
import {
  useTranscriptDocumentExpanded,
  useTranscriptRenderMode,
} from '../../transcriptRenderMode';
import { cssUrlVar } from '../../utils/cssUrlVar';
import { workspaceBasename } from '../../utils/workspace';
import { useMessageSender } from '../../messageSenderContext';
import {
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  formatReplyQuotePreview,
  MAX_QUOTED_PROMPT_LENGTH,
  parseReplyQuotesFromMessage,
  type ReplyQuote,
} from '../../utils/reply-quote';
import flashStyles from '../MessageLocateFlash.module.css';
import styles from './UserMessage.module.css';

const EMPTY_REPLY_QUOTES: readonly ReplyQuote[] = [];
// Keep in sync with `.chatContentCollapsed` max-height in UserMessage.module.css.
const COLLAPSED_USER_MESSAGE_MAX_HEIGHT_PX = 400;

// A long prompt at the edge of the virtual window can mount at full height,
// collapse, leave the window and immediately mount again. Reuse its last
// measurement until the observer checks the current width.
const overflowingPrompts = new WeakSet<object>();

interface UserMessageImage {
  data: string;
  mimeType: string;
  attachmentId?: string;
}

interface UserMessageFile {
  name: string;
  mimeType: string;
  data?: Blob;
  text?: string;
  attachmentId?: string;
}

interface UserMessageProps {
  content: string;
  overflowKey?: object;
  measureBeforePaint?: boolean;
  source?: string;
  images?: UserMessageImage[];
  files?: UserMessageFile[];
  inputAnnotations?: readonly DaemonInputAnnotation[];
  isLocateFlashing?: boolean;
  expandOnSearch?: boolean;
  sendFailed?: boolean;
  sendFailedStatus?: 'failed' | 'uncertain';
  onRetrySend?: () => void;
  /** Render the message as an in-place editor instead of rendered content. */
  editing?: boolean;
  /** The edited text is being sent; the editor stays open and inert. */
  submittingEdit?: boolean;
  /** Submit trimmed text; attachment-only messages may have empty text. */
  onEditSubmit?: (content: string) => void;
  onEditCancel?: () => void;
  /** Click an uploaded image to preview it in the right panel. */
  onImagePreview?: (src: string, alt?: string, source?: ImageTabSource) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  /** Set when a workspace agent, not the user, posted this message. */
  author?: DaemonMessageAuthor;
  /** Set when another session sent this message here. */
  sentFrom?: DaemonInputSourceAnnotation;
  /** Set when the user sent this message to another session with `/send`. */
  sentTo?: SessionMessageTarget;
  /** Locate and highlight the quoted assistant reply when clicking a quote chip. */
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
}

interface ScheduledTaskRunContent {
  name: string;
  id: string;
  cron: string;
  triggeredAt: string;
  trigger: 'scheduled' | 'manual';
  prompt: string;
}

// Mirrors `SCHEDULED_TASK_RUN_INSTRUCTION` in serve/src/support/runtime/scheduled-task-run.ts
// (the client cannot import that package): the header `buildScheduledTaskRunPrompt`
// puts ahead of the task's own instructions. Change both together.
const SCHEDULED_TASK_RUN_INSTRUCTION =
  'This is a scheduled task run. Execute the instructions below now. Do not create or modify a schedule unless the instructions explicitly ask you to.';

function parseScheduledTaskRunContent(
  content: string,
): ScheduledTaskRunContent | null {
  const separator = `\n\n${SCHEDULED_TASK_RUN_INSTRUCTION}\n\n`;
  const separatorIndex = content.indexOf(separator);
  if (separatorIndex < 0) return null;
  const lines = content.slice(0, separatorIndex).split('\n');
  if (lines.length !== 6 || lines[5] !== 'Session: new chat for this run') {
    return null;
  }
  const values = [
    ['Scheduled task: ', lines[0]],
    ['Task ID: ', lines[1]],
    ['Schedule: ', lines[2]],
    ['Triggered at: ', lines[3]],
    ['Trigger: ', lines[4]],
  ] as const;
  if (values.some(([prefix, line]) => !line?.startsWith(prefix))) return null;
  const trigger = lines[4]!.slice('Trigger: '.length);
  if (trigger !== 'scheduled' && trigger !== 'manual') return null;
  return {
    name: lines[0]!.slice('Scheduled task: '.length),
    id: lines[1]!.slice('Task ID: '.length),
    cron: lines[2]!.slice('Schedule: '.length),
    triggeredAt: lines[3]!.slice('Triggered at: '.length),
    trigger,
    prompt: content.slice(separatorIndex + separator.length),
  };
}

function ScheduledTaskRunMessage({ run }: { run: ScheduledTaskRunContent }) {
  const { language, t } = useI18n();
  const triggeredAt = new Date(run.triggeredAt);
  const triggeredAtLabel = Number.isNaN(triggeredAt.getTime())
    ? run.triggeredAt
    : triggeredAt.toLocaleString(language);
  return (
    <div
      className={styles.scheduledTaskRun}
      data-web-shell-scheduled-task-run-message
    >
      <div className={styles.scheduledTaskHeader}>
        <span className={styles.scheduledTaskIcon} aria-hidden="true">
          <CalendarClockIcon />
        </span>
        <span className={styles.scheduledTaskHeading}>
          <span className={styles.scheduledTaskEyebrow}>
            {t('scheduledTasks.runContext.title')}
          </span>
          <strong className={styles.scheduledTaskName}>{run.name}</strong>
        </span>
      </div>
      <div className={styles.scheduledTaskMeta}>
        <span className={styles.scheduledTaskMetaItem} title={run.cron}>
          <span>{t('scheduledTasks.runContext.schedule')}</span>
          <code>{describeCron(run.cron, t)}</code>
        </span>
        <span className={styles.scheduledTaskMetaItem}>
          <span>{t('scheduledTasks.runContext.triggeredAt')}</span>
          <time dateTime={run.triggeredAt}>{triggeredAtLabel}</time>
        </span>
        <span className={styles.scheduledTaskBadge}>
          {t(
            run.trigger === 'manual'
              ? 'scheduledTasks.runContext.trigger.manual'
              : 'scheduledTasks.runContext.trigger.scheduled',
          )}
        </span>
        <span className={styles.scheduledTaskBadge}>
          {t('scheduledTasks.sessionMode.perRun')}
        </span>
      </div>
      <div className={styles.scheduledTaskId}>
        {t('scheduledTasks.runContext.taskId')}: <code>{run.id}</code>
      </div>
      <div className={styles.scheduledTaskPrompt}>
        {renderUserMessageText(run.prompt)}
      </div>
    </div>
  );
}

function AutomaticTriggerMessage({
  source,
  summary,
  hasDetails,
  expanded,
  onToggle,
  children,
}: {
  source: 'cron' | 'loop';
  summary: string;
  hasDetails: boolean;
  expanded: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const documentMode = useTranscriptRenderMode() === 'document';
  return (
    <div
      className={styles.scheduledTaskRun}
      data-web-shell-automatic-trigger-message
      data-source={source}
    >
      <div
        className={`${styles.scheduledTaskHeader} ${styles.automaticTriggerHeader}`}
      >
        <span className={styles.scheduledTaskIcon} aria-hidden="true">
          <CalendarClockIcon />
        </span>
        <span className={styles.scheduledTaskHeading}>
          <span className={styles.scheduledTaskEyebrow}>
            {t('userMessage.automatic.title')}
          </span>
          <span
            className={`${styles.scheduledTaskName}${
              hasDetails ? '' : ` ${styles.automaticEchoSummary}`
            }`}
            data-web-shell-automatic-trigger-summary
            title={summary}
          >
            {summary}
          </span>
        </span>
        {!documentMode && hasDetails && (
          <button
            type="button"
            className={`${styles.toggleButton} ${styles.automaticTriggerToggle}`}
            aria-expanded={expanded}
            onClick={onToggle}
          >
            {t(expanded ? 'userMessage.showLess' : 'userMessage.showMore')}
          </button>
        )}
      </div>
      {expanded && hasDetails && (
        <div
          className={styles.scheduledTaskPrompt}
          data-web-shell-automatic-trigger-instructions
        >
          {children}
        </div>
      )}
    </div>
  );
}

function renderUserMessageText(text: string, isContinuation?: boolean) {
  // Preserve captured line breaks separately from the slash tokens.
  return text.split(/(^|\r\n?|\n)(\/[^ \r\n]*)/g).map((part, index) => {
    const content = part.includes('://') ? (
      <LinkifiedText key={index} text={part} />
    ) : (
      part
    );
    return index % 3 === 2 &&
      (!isContinuation || index > 2 || text[0] !== '/') ? (
      <span key={index} data-web-shell-user-slash-command>
        {content}
      </span>
    ) : (
      content
    );
  });
}

function DefaultUserMessageContent({
  composerTagIcons,
  content,
  inputAnnotations,
  onComposerTagClick,
  onFileTagClick,
  renderComposerTag,
  renderComposerTagTooltip,
}: {
  composerTagIcons?: WebShellComposerTagIconMap;
  content: string;
  inputAnnotations?: readonly DaemonInputAnnotation[];
  onComposerTagClick?: ComposerTagClickHandler;
  onFileTagClick?: ComposerTagClickHandler;
  renderComposerTag?: ComposerTagRenderer;
  renderComposerTagTooltip?: ComposerTagRenderer;
}) {
  // Submit-time annotations are the source of truth for reference chips.
  // Unannotated serialized text stays plain text.
  const segments = useMemo(
    () => splitComposerTagContentByAnnotations(content, inputAnnotations),
    [content, inputAnnotations],
  );
  return (
    <>
      {segments.map((segment, index) =>
        segment.type === 'text' ? (
          renderUserMessageText(segment.text, index > 0)
        ) : (
          <ReadonlyComposerTag
            composerTagIcons={composerTagIcons}
            key={`${segment.tag.id}:${index}`}
            onComposerTagClick={
              segment.tag.kind === 'file'
                ? isPreviewableFileComposerTag(segment.tag)
                  ? onFileTagClick
                  : onComposerTagClick
                : onComposerTagClick
            }
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
            tag={segment.tag}
            title={segment.tag.serialized}
            preserveCustomKindLabel
          />
        ),
      )}
    </>
  );
}

function SenderLine({
  annotation,
  kind,
}: {
  annotation: {
    sessionId: string;
    workspaceCwd: string;
    title?: string;
    origin?: 'agent' | 'user';
  };
  kind: 'from' | 'to';
}) {
  const { t } = useI18n();
  const sender = useMessageSender();
  const title =
    annotation.title?.trim() ||
    sender
      ?.resolveSenderTitle?.(annotation.sessionId, annotation.workspaceCwd)
      ?.trim() ||
    annotation.sessionId.slice(0, 8);
  const workspace = workspaceBasename(annotation.workspaceCwd);
  const isParent =
    kind === 'from' && sender?.parentSessionId === annotation.sessionId;
  const crossWorkspace =
    Boolean(sender?.workspaceCwd) &&
    sender?.workspaceCwd !== annotation.workspaceCwd;
  const label = isParent
    ? crossWorkspace
      ? t('user.sentFromParentWorkspace', { session: title, workspace })
      : t('user.sentFromParent', { session: title })
    : t(kind === 'from' ? 'user.sentFrom' : 'user.sentTo', {
        session: title,
        workspace,
      });
  const byPerson = kind === 'from' && annotation.origin === 'user';
  const onOpenSession = sender?.onOpenSession;
  const request = {
    sessionId: annotation.sessionId,
    workspaceCwd: annotation.workspaceCwd,
    title,
  };
  const open =
    kind === 'from' &&
    onOpenSession &&
    onOpenSession.canOpen?.(request) !== false
      ? () => onOpenSession(request)
      : undefined;
  const body =
    kind === 'from' ? (
      <>
        <GitBranchIcon
          size={12}
          aria-hidden="true"
          className={styles.sentFromIcon}
        />
        <span className={styles.sentFromLabel}>{label}</span>
        {byPerson && (
          <span className={styles.sentFromPersonBadge}>
            {t('user.sentFromByPerson')}
          </span>
        )}
      </>
    ) : (
      label
    );
  const className =
    kind === 'from'
      ? `${styles.senderPill}${open ? ` ${styles.sentFromButton}` : ''}`
      : styles.sentFrom;
  const dataAttrs =
    kind === 'from'
      ? { 'data-web-shell-user-sent-from': '' }
      : { 'data-web-shell-user-sent-to': '' };
  return open ? (
    <button
      type="button"
      className={className}
      title={annotation.workspaceCwd}
      onClick={open}
      {...dataAttrs}
    >
      {body}
    </button>
  ) : (
    <div className={className} title={annotation.workspaceCwd} {...dataAttrs}>
      {body}
    </div>
  );
}

export const UserMessage = memo(function UserMessage({
  content,
  overflowKey,
  measureBeforePaint,
  source,
  images,
  files,
  inputAnnotations,
  isLocateFlashing = false,
  expandOnSearch = false,
  sendFailed = false,
  sendFailedStatus = 'failed',
  onRetrySend,
  editing = false,
  submittingEdit = false,
  onEditSubmit,
  onEditCancel,
  onImagePreview,
  onAttachmentPreview,
  author,
  sentFrom,
  sentTo,
  onLocateReplyQuote,
}: UserMessageProps) {
  const { t } = useI18n();
  const transcriptRenderMode = useTranscriptRenderMode();
  const documentMode = transcriptRenderMode === 'document';
  const documentExpanded = useTranscriptDocumentExpanded();
  const {
    parseUserMessageContent,
    renderUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
  } = useWebShellCustomization();
  const contentRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [heightOverflowing, setHeightOverflowing] = useState(
    () => !!overflowKey && overflowingPrompts.has(overflowKey),
  );
  const updateOverflow = useCallback(
    (overflowing: boolean) => {
      if (overflowKey && !documentMode && !editing) {
        if (overflowing) overflowingPrompts.add(overflowKey);
        else overflowingPrompts.delete(overflowKey);
      }
      setHeightOverflowing(overflowing);
    },
    [overflowKey, documentMode, editing],
  );
  const scheduledTaskRun = useMemo(
    () => parseScheduledTaskRunContent(content),
    [content],
  );
  const automaticTriggerSource =
    !scheduledTaskRun &&
    // A host-provided renderer owns the complete body, including any redaction.
    !renderUserMessageContent &&
    !parseUserMessageContent &&
    !renderComposerTag &&
    !renderComposerTagTooltip &&
    isAutomaticTriggerSource(source)
      ? source
      : undefined;
  const automaticPresentation = useMemo(() => {
    if (!automaticTriggerSource) return undefined;
    return {
      summary: content.replace(/\s+/g, ' ').trim(),
      // These runtime echoes contain only a label, not the full modelText.
      hasDetails: !isDetailFreeAutomaticEcho(content),
    };
  }, [automaticTriggerSource, content]);
  const autofixPrCommand =
    import.meta.env.MODE === 'transcript' ||
    scheduledTaskRun ||
    isAutomaticTriggerSource(source) ||
    renderUserMessageContent ||
    parseUserMessageContent ||
    renderComposerTag ||
    renderComposerTagTooltip ||
    author ||
    inputAnnotations?.length ||
    !content.trimStart().startsWith('/autofix-pr')
      ? null
      : parseAutofixPrCommand(content);
  const parseReplyQuotesEnabled =
    !scheduledTaskRun && !automaticTriggerSource && !autofixPrCommand;
  const parsedReplyQuotes = useMemo(() => {
    if (!parseReplyQuotesEnabled) {
      return {
        quotes: EMPTY_REPLY_QUOTES,
        body: content,
        bodyStartOffset: 0,
      };
    }
    const parsed = parseReplyQuotesFromMessage(content);
    if (parsed.quotes.length === 0) {
      return {
        quotes: EMPTY_REPLY_QUOTES,
        body: content,
        bodyStartOffset: 0,
      };
    }
    return parsed;
  }, [content, parseReplyQuotesEnabled]);
  const hasReplyQuotes = parsedReplyQuotes.quotes.length > 0;
  const effectiveContent = hasReplyQuotes ? parsedReplyQuotes.body : content;
  const effectiveInputAnnotations = useMemo(() => {
    if (!hasReplyQuotes || !inputAnnotations?.length) return inputAnnotations;
    const offset = parsedReplyQuotes.bodyStartOffset;
    const shifted = inputAnnotations
      .map((annotation) => ({
        ...annotation,
        start: annotation.start - offset,
        end: annotation.end - offset,
      }))
      .filter(
        (annotation) =>
          annotation.start >= 0 && annotation.end <= effectiveContent.length,
      );
    return shifted.length > 0 ? shifted : undefined;
  }, [
    effectiveContent.length,
    hasReplyQuotes,
    inputAnnotations,
    parsedReplyQuotes.bodyStartOffset,
  ]);
  const initialEditDraft = hasReplyQuotes ? parsedReplyQuotes.body : content;
  // The draft lives here so opening the editor always starts from the message
  // as recorded, not from a stale keystroke the user cancelled earlier.
  const [draft, setDraft] = useState(initialEditDraft);
  const [editError, setEditError] = useState<string | undefined>();
  useEffect(() => {
    if (editing) {
      setDraft(initialEditDraft);
      setEditError(undefined);
    }
  }, [editing, initialEditDraft]);
  const submitEdit = useCallback(() => {
    const next = draft.trim();
    if (
      (!next && !hasReplyQuotes && !images?.length && !files?.length) ||
      submittingEdit
    ) {
      return;
    }
    const submitted = hasReplyQuotes
      ? expandPromptWithReplyQuotes(parsedReplyQuotes.quotes, next)
      : next;
    if (
      hasReplyQuotes &&
      exceedsExpandedPromptLength(submitted, MAX_QUOTED_PROMPT_LENGTH)
    ) {
      setEditError(
        t('replyQuote.promptTooLong', {
          current: submitted.length,
          max: MAX_QUOTED_PROMPT_LENGTH,
        }),
      );
      return;
    }
    setEditError(undefined);
    onEditSubmit?.(submitted);
  }, [
    draft,
    files?.length,
    hasReplyQuotes,
    images?.length,
    onEditSubmit,
    parsedReplyQuotes.quotes,
    submittingEdit,
    t,
  ]);
  const handleEditKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (submittingEdit) return;
      // An IME candidate window owns Enter and Escape while composing.
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229)
        return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onEditCancel?.();
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        submitEdit();
      }
    },
    [onEditCancel, submitEdit, submittingEdit],
  );
  const handleComposerTagClick = useCallback<ComposerTagClickHandler>(
    (info) => {
      if (isPreviewableFileComposerTag(info.tag)) {
        onAttachmentPreview?.({
          name: info.tag.value.split(/[\\/]/).pop() ?? info.tag.value,
          workspacePath: info.tag.value,
        });
      }
      onComposerTagClick?.(info);
    },
    [onAttachmentPreview, onComposerTagClick],
  );
  const fileTagClick =
    onAttachmentPreview || onComposerTagClick
      ? handleComposerTagClick
      : undefined;
  const expansionGeneration = {
    // Replay aliases do not change the automatic variant or hide its details.
    automatic: automaticTriggerSource !== undefined,
    content,
    imageCount: images?.length ?? 0,
    fileCount: files?.length ?? 0,
    editing,
  };
  const [detailsGeneration, setDetailsGeneration] =
    useState(expansionGeneration);
  if (
    detailsGeneration.automatic !== expansionGeneration.automatic ||
    detailsGeneration.content !== content ||
    detailsGeneration.imageCount !== expansionGeneration.imageCount ||
    detailsGeneration.fileCount !== expansionGeneration.fileCount ||
    detailsGeneration.editing !== editing
  ) {
    // React compares this render against committed state, so an abandoned render cannot leak its generation into the current presentation.
    setDetailsGeneration(expansionGeneration);
    setExpanded(false);
  }
  const interactiveDetailsExpanded =
    detailsGeneration.automatic === expansionGeneration.automatic &&
    detailsGeneration.content === content &&
    detailsGeneration.imageCount === expansionGeneration.imageCount &&
    detailsGeneration.fileCount === expansionGeneration.fileCount &&
    detailsGeneration.editing === editing &&
    expanded;
  const automaticInstructionsExpanded =
    !automaticTriggerSource ||
    (automaticPresentation?.hasDetails &&
      (documentMode ? documentExpanded : interactiveDetailsExpanded));
  const renderedContent = useMemo(() => {
    if (scheduledTaskRun) {
      return <ScheduledTaskRunMessage run={scheduledTaskRun} />;
    }
    if (!automaticInstructionsExpanded) return null;
    const explicit = renderUserMessageContent?.({
      content,
      images,
      files,
      inputAnnotations,
    });
    if (explicit !== undefined && explicit !== null) return explicit;

    const renderBody = (): ReactNode => {
      if (hasReplyQuotes && effectiveContent.trim().length === 0) return null;
      if (effectiveInputAnnotations && effectiveInputAnnotations.length > 0) {
        return (
          <DefaultUserMessageContent
            composerTagIcons={composerTagIcons}
            content={effectiveContent}
            inputAnnotations={effectiveInputAnnotations}
            onComposerTagClick={onComposerTagClick}
            onFileTagClick={fileTagClick}
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
          />
        );
      }
      const parts = parseUserMessageContentSafely(
        effectiveContent,
        parseUserMessageContent,
        '[WebShell] failed to parse user message content',
      );
      if (!parts) return renderUserMessageText(effectiveContent);
      const mergedParts: Array<(typeof parts)[number]> = [];
      for (const part of parts) {
        const previous = mergedParts.at(-1);
        if (part.type === 'text' && previous?.type === 'text') {
          mergedParts[mergedParts.length - 1] = {
            type: 'text',
            text: previous.text + part.text,
          };
        } else {
          mergedParts.push(part);
        }
      }
      return mergedParts.map((part, index) => {
        if (part.type === 'text') {
          return renderUserMessageText(part.text, index > 0);
        }
        return (
          <ReadonlyComposerTag
            key={`${part.tag.id}-${index}`}
            tag={part.tag}
            composerTagIcons={composerTagIcons}
            renderComposerTag={renderComposerTag}
            renderComposerTagTooltip={renderComposerTagTooltip}
            onComposerTagClick={
              part.tag.kind === 'file'
                ? isPreviewableFileComposerTag(part.tag)
                  ? fileTagClick
                  : onComposerTagClick
                : onComposerTagClick
            }
          />
        );
      });
    };

    const bodyNode = renderBody();
    if (!hasReplyQuotes) return bodyNode;

    return (
      <>
        <div
          className={`${styles.replyQuoteList}${
            bodyNode ? ` ${styles.replyQuoteListWithBody}` : ''
          }`}
          data-user-message-quotes=""
        >
          {parsedReplyQuotes.quotes.map((quote, index) => {
            const preview = formatReplyQuotePreview(quote.text, 72);
            const icon = (
              <svg
                className={styles.replyQuoteIcon}
                viewBox="0 0 16 16"
                width="11"
                height="11"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M6.5 6H4a1 1 0 0 0-1 1v2.5a1 1 0 0 0 1 1h2.5V6Zm0 0V5a2 2 0 0 1 2-2m4.5 3h-2.5a1 1 0 0 0-1 1v2.5a1 1 0 0 0 1 1H13V6Zm0 0V5a2 2 0 0 1 2-2" />
              </svg>
            );
            if (onLocateReplyQuote && !documentMode) {
              return (
                <button
                  key={`${quote.messageId}:${index}`}
                  type="button"
                  className={styles.replyQuoteChip}
                  data-user-quote-chip=""
                  onClick={() => onLocateReplyQuote(quote)}
                  title={quote.text}
                  aria-label={t('replyQuote.jumpToSource', { preview })}
                >
                  {icon}
                  <span className={styles.replyQuotePreview}>{preview}</span>
                </button>
              );
            }
            return (
              <span
                key={`${quote.messageId}:${index}`}
                className={styles.replyQuoteChipStatic}
                data-user-quote-chip=""
                title={quote.text}
              >
                {icon}
                <span className={styles.replyQuotePreview}>{preview}</span>
              </span>
            );
          })}
        </div>
        {bodyNode}
      </>
    );
  }, [
    content,
    images,
    files,
    inputAnnotations,
    hasReplyQuotes,
    effectiveContent,
    effectiveInputAnnotations,
    parsedReplyQuotes.quotes,
    onLocateReplyQuote,
    documentMode,
    t,
    fileTagClick,
    onComposerTagClick,
    parseUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    renderUserMessageContent,
    scheduledTaskRun,
    automaticInstructionsExpanded,
  ]);
  const bodyContent =
    automaticTriggerSource && automaticPresentation ? (
      <AutomaticTriggerMessage
        source={automaticTriggerSource}
        summary={automaticPresentation.summary}
        hasDetails={automaticPresentation.hasDetails}
        expanded={documentMode ? documentExpanded : interactiveDetailsExpanded}
        onToggle={() => setExpanded((value) => !value)}
      >
        {renderedContent}
      </AutomaticTriggerMessage>
    ) : autofixPrCommand ? (
      <AutofixPrCommandMessage
        command={autofixPrCommand}
        documentMode={documentMode}
        expanded={documentMode ? documentExpanded : interactiveDetailsExpanded}
        onToggle={() => setExpanded((value) => !value)}
      >
        {renderedContent}
      </AutofixPrCommandMessage>
    ) : (
      renderedContent
    );

  const measureOverflow = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    updateOverflow(el.scrollHeight > COLLAPSED_USER_MESSAGE_MAX_HEIGHT_PX);
  }, [updateOverflow]);

  const summarizedCommand = autofixPrCommand !== null;
  // The generation above handles variant changes without resetting aliases.
  useLayoutEffect(() => {
    if (!automaticTriggerSource) {
      setExpanded(false);
      // An evicted history page can return with a fresh measurement key.
      // Fold it before the next wheel event releases the reading anchor.
      if (
        !summarizedCommand &&
        (measureBeforePaint || typeof ResizeObserver === 'undefined')
      ) {
        measureOverflow();
      }
    }
    // `editing` is a dep so leaving the editor re-measures the re-shown
    // content: it is `hidden` while editing, which reads as zero height.
  }, [
    content,
    images?.length,
    files?.length,
    editing,
    automaticTriggerSource,
    summarizedCommand,
    measureBeforePaint,
    measureOverflow,
  ]);

  useLayoutEffect(() => {
    if (expandOnSearch && !automaticTriggerSource) setExpanded(true);
  }, [expandOnSearch, automaticTriggerSource]);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (
      !el ||
      automaticTriggerSource ||
      autofixPrCommand ||
      typeof ResizeObserver === 'undefined'
    ) {
      return;
    }
    // At fractional zoom a 400px cap can measure 399.984375px. Match
    // scrollHeight's integer precision before ruling out overflow.
    const observer = new ResizeObserver(([entry]) => {
      const height = Math.round(entry.contentRect.height);
      if (height < COLLAPSED_USER_MESSAGE_MAX_HEIGHT_PX) {
        updateOverflow(false);
      } else {
        measureOverflow();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [
    content,
    images?.length,
    files?.length,
    editing,
    automaticTriggerSource,
    autofixPrCommand,
    measureOverflow,
    updateOverflow,
  ]);

  const retryLabel =
    sendFailedStatus === 'uncertain'
      ? t('userMessage.retryUncertain')
      : t('userMessage.retrySend');

  return (
    <div className={styles.chatMessageRow} data-web-shell-user-row>
      <div className={styles.chatMessageColumn}>
        {sentFrom && <SenderLine annotation={sentFrom} kind="from" />}
        {sentTo && <SenderLine annotation={sentTo} kind="to" />}
        {author && (
          <div className={styles.author}>
            <AuthorAvatar name={author.name} color={author.color} />
            <span className={styles.authorName}>{author.name}</span>
          </div>
        )}
        <div className={styles.chatMessageBodyRow}>
          {sendFailed && onRetrySend && (
            <TooltipProvider delayDuration={200} disableHoverableContent>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className={styles.sendFailureIndicator}
                    onClick={onRetrySend}
                    aria-label={retryLabel}
                    data-send-failed-status={sendFailedStatus}
                  >
                    <svg
                      viewBox="0 0 16 16"
                      aria-hidden="true"
                      width="12"
                      height="12"
                    >
                      <path
                        d="M8 3.25v5.5"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                      />
                      <circle cx="8" cy="12" r="1.15" fill="currentColor" />
                    </svg>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top" variant="black">
                  {retryLabel}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          )}
          <div
            className={`${styles.chatMessageContentColumn}${
              isLocateFlashing && content.trim().length === 0
                ? ` ${flashStyles.flash}`
                : ''
            }`}
          >
            {images && images.length > 0 && (
              <div className={styles.chatImages} data-web-shell-user-images>
                {images.map((img, index) => {
                  const src = img.data.startsWith('data:')
                    ? img.data
                    : `data:${img.mimeType};base64,${img.data}`;
                  if (!isSafeImageSrc(src)) return null;
                  return (
                    <img
                      key={index}
                      src={src}
                      alt={t('user.uploadedImage', { index: index + 1 })}
                      className={`${styles.chatImageThumb}${
                        onImagePreview
                          ? ` ${styles.chatImageThumbInteractive}`
                          : ''
                      }`}
                      onClick={
                        onImagePreview
                          ? () =>
                              onImagePreview(
                                src,
                                t('user.uploadedImage', { index: index + 1 }),
                                img.attachmentId
                                  ? {
                                      kind: 'attachment',
                                      attachmentId: img.attachmentId,
                                    }
                                  : undefined,
                              )
                          : undefined
                      }
                    />
                  );
                })}
              </div>
            )}
            {files && files.length > 0 && (
              <div className={styles.chatFiles} data-web-shell-user-files>
                {files.map((file, index) => {
                  const previewable = Boolean(
                    onAttachmentPreview &&
                      (file.data !== undefined ||
                        file.text !== undefined ||
                        file.attachmentId),
                  );
                  return (
                    <span
                      key={`${file.name}-${index}`}
                      className={`${styles.chatFileChip}${
                        previewable ? ` ${styles.chatFileChipPreviewable}` : ''
                      }`}
                      role={previewable ? 'button' : undefined}
                      tabIndex={previewable ? 0 : undefined}
                      onClick={
                        previewable
                          ? () => onAttachmentPreview?.(file)
                          : undefined
                      }
                      onKeyDown={(event) => {
                        if (
                          previewable &&
                          (event.key === 'Enter' || event.key === ' ')
                        ) {
                          event.preventDefault();
                          onAttachmentPreview?.(file);
                        }
                      }}
                    >
                      <FileAttachmentContent
                        name={file.name}
                        mimeType={file.mimeType}
                      />
                    </span>
                  );
                })}
              </div>
            )}
            {(content.trim().length > 0 || editing) && (
              <div
                className={`${styles.chatBubble}${
                  scheduledTaskRun || automaticTriggerSource
                    ? ` ${styles.scheduledTaskBubble}`
                    : ''
                }${
                  automaticTriggerSource
                    ? ` ${styles.automaticTriggerBubble}`
                    : ''
                }${
                  sentFrom && !scheduledTaskRun && !automaticTriggerSource
                    ? ` ${styles.forwardedBubble}`
                    : ''
                }${isLocateFlashing ? ` ${flashStyles.flash}` : ''}`}
                data-web-shell-user-bubble
              >
                <div
                  ref={contentRef}
                  dir="auto"
                  className={`${styles.chatContent} ${
                    heightOverflowing &&
                    !documentMode &&
                    !expanded &&
                    !automaticTriggerSource &&
                    !autofixPrCommand
                      ? styles.chatContentCollapsed
                      : ''
                  }`}
                  hidden={editing}
                >
                  <SelectionCopyMenu
                    className=""
                    content={content}
                    enabled={
                      transcriptRenderMode === 'interactive' &&
                      !editing &&
                      !submittingEdit
                    }
                  >
                    {bodyContent}
                  </SelectionCopyMenu>
                </div>
                {editing && (
                  <div className={styles.editArea}>
                    <textarea
                      className={styles.editInput}
                      value={draft}
                      onChange={(event) => {
                        setDraft(event.target.value);
                        if (editError) setEditError(undefined);
                      }}
                      onKeyDown={handleEditKeyDown}
                      aria-label={t('userMessage.edit')}
                      readOnly={submittingEdit}
                      autoFocus
                    />
                    {editError && (
                      <div
                        className={styles.editError}
                        role="alert"
                        data-user-message-edit-error=""
                      >
                        {editError}
                      </div>
                    )}
                    <div className={styles.editActions}>
                      <button
                        type="button"
                        className={styles.editCancel}
                        onClick={onEditCancel}
                        disabled={submittingEdit}
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        className={styles.editSubmit}
                        onClick={submitEdit}
                        disabled={
                          submittingEdit ||
                          (!draft.trim() &&
                            !hasReplyQuotes &&
                            !images?.length &&
                            !files?.length)
                        }
                      >
                        {submittingEdit
                          ? t('userMessage.editSending')
                          : t('userMessage.editSubmit')}
                      </button>
                    </div>
                  </div>
                )}
                {heightOverflowing &&
                  !documentMode &&
                  !editing &&
                  !automaticTriggerSource &&
                  !autofixPrCommand && (
                    <button
                      type="button"
                      className={styles.toggleButton}
                      onClick={() => setExpanded((value) => !value)}
                    >
                      <span>
                        {expanded
                          ? t('userMessage.showLess')
                          : t('userMessage.showMore')}
                      </span>
                      <svg
                        className={`${styles.toggleIcon} ${
                          expanded ? styles.toggleIconExpanded : ''
                        }`}
                        viewBox="0 0 16 16"
                        aria-hidden="true"
                      >
                        <path
                          d="m4 6 4 4 4-4"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
});

function getTagText(tag: WebShellComposerTag): string {
  return getComposerTagDisplay(tag);
}

export function ReadonlyComposerTag({
  tag,
  composerTagIcons,
  renderComposerTag,
  renderComposerTagTooltip,
  onComposerTagClick,
  title,
  preserveCustomKindLabel = false,
}: {
  tag: WebShellComposerTag;
  composerTagIcons: WebShellComposerTagIconMap | undefined;
  renderComposerTag: ComposerTagRenderer | undefined;
  renderComposerTagTooltip: ComposerTagRenderer | undefined;
  onComposerTagClick: ComposerTagClickHandler | undefined;
  title?: string;
  preserveCustomKindLabel?: boolean;
}) {
  const info = { tag, placement: 'user-message' as const, readonly: true };
  let custom: ReactNode | null | undefined;
  let tooltip: ReactNode | null | undefined;
  try {
    custom = renderComposerTag?.(info);
  } catch (error) {
    console.warn('[WebShell] user message tag render failed', error);
  }
  try {
    tooltip = renderComposerTagTooltip?.(info);
  } catch (error) {
    console.warn('[WebShell] user message tag tooltip render failed', error);
  }
  const clickable = Boolean(onComposerTagClick);
  const quoteTag = tag.kind === 'quote';
  const viewModel = preserveCustomKindLabel
    ? getComposerTagViewModel(tag, composerTagIcons)
    : null;
  const rawTagLabel = getComposerTagLabel(tag);
  const tagValue = viewModel?.tagValue ?? getComposerTagValue(tag);
  const tagLabel = viewModel?.tagLabel ?? (tag.kind ? '' : rawTagLabel);
  const fallback = viewModel?.fallback ?? tag.id;
  const iconUrl =
    tag.icon ??
    viewModel?.iconUrl ??
    getComposerTagIconUrl(tag.kind, composerTagIcons);
  const safeIconUrl =
    iconUrl && (isBuiltinComposerTagIconUrl(iconUrl) || isSafeImageSrc(iconUrl))
      ? iconUrl
      : undefined;
  return (
    <span
      className={`${styles.messageTag}${
        clickable ? ` ${styles.messageTagClickable}` : ''
      }${quoteTag ? ` ${styles.messageTagQuote}` : ''}`}
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      title={title ?? getTagText(tag)}
      onClick={(event) => {
        if (!clickable) return;
        event.stopPropagation();
        onComposerTagClick?.({
          ...info,
          anchorRect: event.currentTarget.getBoundingClientRect(),
        });
      }}
      onKeyDown={(event) => {
        if (!clickable) return;
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        onComposerTagClick?.({
          ...info,
          anchorRect: event.currentTarget.getBoundingClientRect(),
        });
      }}
    >
      {custom ?? (
        <>
          {isPreviewableFileComposerTag(tag) &&
          !tag.icon &&
          safeIconUrl === getComposerTagIconUrl('file') ? (
            <FileTypeIcon
              name={tagValue}
              size={16}
              className={styles.fileTagIcon}
              aria-hidden="true"
            />
          ) : safeIconUrl ? (
            <span
              className={styles.messageTagIcon}
              style={cssUrlVar('--user-message-tag-icon-url', safeIconUrl)}
              aria-hidden="true"
            />
          ) : null}
          {tagLabel && (
            <span className={styles.messageTagLabel}>{tagLabel}</span>
          )}
          {tagValue ? (
            <span
              className={styles.messageTagValue}
              dir={tag.kind === 'file' ? 'ltr' : undefined}
            >
              {tagValue}
            </span>
          ) : !tagLabel ? (
            <span className={styles.messageTagLabel}>{fallback}</span>
          ) : null}
        </>
      )}
      {tooltip !== undefined && tooltip !== null && (
        <span
          className={styles.messageTagTooltip}
          role="tooltip"
          // Mounted but visually hidden: never part of a copied or quoted
          // selection.
          data-selection-copy-ignore
        >
          {tooltip}
        </span>
      )}
    </span>
  );
}
