import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactElement,
} from 'react';
import type {
  ACPToolCall,
  Message,
  PermissionRequest,
  TodoItem,
  ToolGroupMessage,
} from '../adapters/types';
import type { DaemonContextMemoryDetail } from '@qwen-code/web-shell/daemon-react-sdk';
import { CompactModeContext } from '../WebShellContexts';
import type {
  WebShellAssistantFeedbackRating,
  WebShellAssistantTurnFooterRenderInfo,
  WebShellSource,
} from '../customization';
import { useI18n } from '../i18n';
import { ErrorBoundary } from './ErrorBoundary';
import { MessageTimestamp } from './MessageTimestamp';
import { UserMessage } from './messages/UserMessage';
import { QuestionAnswerMessage } from './messages/QuestionAnswerMessage';
import {
  extractText,
  getQuestionAnswerResult,
  isCompletedAskUserQuestion,
} from './messages/toolFormatting';
import {
  ThinkingMessage,
  type SessionContentGenerator,
} from './messages/AssistantMessage';
import { AssistantMessageRow } from './messages/AssistantMessageRow';
import { displayAssistantContent } from './messages/autofix-pr-answer-json';
import { SystemMessage } from './messages/SystemMessage';
import { ToolGroup } from './messages/ToolGroup';
import type { TurnOutputOpenRequest } from './artifacts/TurnOutputs';
import { isSummaryRunId } from './summaryRunId';
import { PlanMessage } from './messages/PlanMessage';
import { BtwMessage } from './messages/BtwMessage';
import {
  UserShellMessage,
  type UserShellMessageActions,
} from './messages/UserShellMessage';
import { InsightProgress } from './InsightProgress';
import { InsightReady } from './InsightReady';
import type {
  AttachmentPreviewRequest,
  DaemonAssistantMessage,
} from '../adapters/messageTypes';
import { isTurnCallsPrompt, useOpenTurnCalls } from '../turnCallsContext';
import { useMessageBookmarkAction } from './MessageBookmarkButton';
import { HookStatistics } from './messages/HookStatistics';
import type { HookStatisticsTurn } from './messages/hook-statistics-context';
import {
  formatMessageWithReplyQuotesForPlainCopy,
  type ReplyQuote,
} from '../utils/reply-quote';

interface MessageItemProps {
  hookTurn?: HookStatisticsTurn;
  message: Message;
  overflowKey?: object;
  /** Owning transcript key that qualifies read-aloud playback identity. */
  sessionKey?: string;
  pendingApproval?: PermissionRequest | null;
  /** Run /context detail, exactly like typing it (context-usage panels). */
  onShowContextDetail?: () => void;
  /** Open a context instruction file in a read-only preview. */
  onOpenMemoryFile?: (
    file: DaemonContextMemoryDetail,
    workspaceCwd: string,
  ) => void;
  onLocateBackgroundSource?: (messageId: string, callId?: string) => boolean;
  /** Click an uploaded image in a user message to preview it in the right panel. */
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
  onTurnOutputOpen?: (request: TurnOutputOpenRequest) => void;
  onToolResultOpen?: (itemId: string) => void;
  onInsightReportOpen?: (path: string) => void;
  userShellActions?: UserShellMessageActions;
  workspaceCwd?: string;
  showRetryHint?: boolean;
  onRetryClick?: () => void;
  sendFailed?: boolean;
  sendFailedStatus?: 'failed' | 'uncertain';
  onRetrySend?: () => void;
  /**
   * Open the in-place editor for this user message. Return `true` when a host
   * owns the edit lifecycle — then the inline editor stays closed.
   */
  onEditUserMessage?: () => boolean | void;
  onDeleteMessage?: () => void;
  deleteMessageDisabled?: boolean;
  /**
   * Send the text the user confirmed in the inline editor. Resolves `false`
   * when the resend was refused or failed; the editor stays open then.
   */
  onSubmitUserMessageEdit?: (
    content: string,
  ) => boolean | void | Promise<boolean | void>;
  onBranchSession?: (branchRecordId?: string) => void | Promise<void>;
  branchRecordId?: string;
  showAssistantActions?: boolean;
  assistantFooterAlwaysVisible?: boolean;
  showAssistantBranch?: boolean;
  /** Turn id marks are keyed by; unset hides the marks for this message. */
  assistantFeedbackTurnId?: string;
  /** Admitted prompt id of the turn; unset hides the marks for this message. */
  assistantFeedbackPromptId?: string;
  assistantFeedbackRating?: WebShellAssistantFeedbackRating;
  onAssistantFeedbackRate?: (
    promptId: string,
    turnId: string,
    rating: WebShellAssistantFeedbackRating | null,
  ) => void;
  isLocateFlashing?: boolean;
  expandOnSearch?: boolean;
  assistantTurnFooterInfo?: WebShellAssistantTurnFooterRenderInfo;
  turnSources?: readonly WebShellSource[];
  onSourceOpen?: (source: WebShellSource) => void;
  generateContent?: SessionContentGenerator;
  stripAutofixAnswerJson?: boolean;
  onQuoteReply?: (quote: ReplyQuote) => void;
  onLocateReplyQuote?: (quote: ReplyQuote) => void;
}

export const MessageItem = memo(function MessageItem({
  message,
  overflowKey,
  sessionKey,
  pendingApproval,
  onShowContextDetail,
  onOpenMemoryFile,
  onLocateBackgroundSource,
  onImagePreview,
  onAttachmentPreview,
  onTurnOutputOpen,
  onToolResultOpen,
  onInsightReportOpen,
  userShellActions,
  workspaceCwd,
  showRetryHint = false,
  onRetryClick,
  sendFailed = false,
  sendFailedStatus,
  onRetrySend,
  onEditUserMessage,
  onDeleteMessage,
  deleteMessageDisabled,
  onSubmitUserMessageEdit,
  onBranchSession,
  branchRecordId,
  showAssistantActions = false,
  hookTurn,
  assistantFooterAlwaysVisible = false,
  showAssistantBranch = false,
  assistantFeedbackTurnId,
  assistantFeedbackPromptId,
  assistantFeedbackRating,
  onAssistantFeedbackRate,
  isLocateFlashing = false,
  expandOnSearch,
  assistantTurnFooterInfo,
  turnSources,
  onSourceOpen,
  generateContent,
  stripAutofixAnswerJson = false,
  onQuoteReply,
  onLocateReplyQuote,
}: MessageItemProps) {
  const { t } = useI18n();
  // The inline editor is owned here because the toggle (in the timestamp row)
  // and the edited bubble are siblings under this row.
  const [editingUserMessage, setEditingUserMessage] = useState(false);
  // Held while the resend is in flight so the editor can show progress and
  // survive a refusal instead of dropping the user's text.
  const [submittingUserMessageEdit, setSubmittingUserMessageEdit] =
    useState(false);
  const openUserMessageEditor = useCallback(() => {
    if (onEditUserMessage?.() === true) return;
    setEditingUserMessage(true);
  }, [onEditUserMessage]);
  const closeUserMessageEditor = useCallback(() => {
    setEditingUserMessage(false);
  }, []);
  const submitUserMessageEdit = useCallback(
    (content: string) => {
      if (!onSubmitUserMessageEdit) return;
      setSubmittingUserMessageEdit(true);
      void Promise.resolve(onSubmitUserMessageEdit(content))
        .catch(() => false)
        .then((accepted) => {
          setSubmittingUserMessageEdit(false);
          if (accepted !== false) setEditingUserMessage(false);
        });
    },
    [onSubmitUserMessageEdit],
  );
  const boundBranchSession = useMemo(
    () =>
      onBranchSession && branchRecordId
        ? () => onBranchSession(branchRecordId)
        : undefined,
    [onBranchSession, branchRecordId],
  );
  const boundFeedbackRate = useMemo(
    () =>
      onAssistantFeedbackRate && assistantFeedbackPromptId
        ? (rating: WebShellAssistantFeedbackRating | null) =>
            onAssistantFeedbackRate(
              assistantFeedbackPromptId,
              assistantFeedbackTurnId ?? '',
              rating,
            )
        : undefined,
    [
      onAssistantFeedbackRate,
      assistantFeedbackPromptId,
      assistantFeedbackTurnId,
    ],
  );
  const compactMode = useContext(CompactModeContext);
  const questionTool =
    message.role === 'tool_group' &&
    message.tools.length === 1 &&
    isCompletedAskUserQuestion(message.tools[0])
      ? message.tools[0]
      : undefined;
  const questionAnswer = questionTool
    ? getQuestionAnswerResult(questionTool)
    : null;
  const answerTimestamp = questionAnswer
    ? (questionTool?.answerTimestamp ?? questionTool?.endTime)
    : undefined;
  const isUserStyled =
    !!questionAnswer ||
    message.role === 'user' ||
    (message.role === 'system' &&
      message.source === 'mid_turn_message_injected');
  const openTurnCalls = useOpenTurnCalls();
  const bookmarkAction = useMessageBookmarkAction(
    message,
    !sendFailed && !editingUserMessage,
  );
  const body = ((): ReactElement | null => {
    switch (message.role) {
      case 'user': {
        const input = (
          <UserMessage
            content={message.content}
            overflowKey={overflowKey ?? message}
            measureBeforePaint={!!overflowKey}
            source={message.source}
            images={message.images}
            files={message.files}
            inputAnnotations={message.inputAnnotations}
            isLocateFlashing={isLocateFlashing}
            expandOnSearch={expandOnSearch}
            sendFailed={sendFailed}
            sendFailedStatus={sendFailedStatus}
            onRetrySend={onRetrySend}
            editing={editingUserMessage}
            submittingEdit={submittingUserMessageEdit}
            onEditSubmit={submitUserMessageEdit}
            onEditCancel={closeUserMessageEditor}
            onImagePreview={onImagePreview}
            onAttachmentPreview={onAttachmentPreview}
            author={message.author}
            sentFrom={message.sentFrom}
            sentTo={message.agentMessage?.sentTo}
            onLocateReplyQuote={onLocateReplyQuote}
          />
        );
        if (
          import.meta.env.MODE === 'transcript' ||
          message.skillActivation?.trigger !== 'manual'
        )
          return input;
        return (
          <div className="min-w-0 w-full">
            <div className="text-right text-xs text-muted-foreground">
              {t('tool.skill.manual')}
              {message.skillActivation.source &&
                ` · ${t(`skills.level.${message.skillActivation.source}`)}`}
            </div>
            {input}
          </div>
        );
      }
      case 'assistant': {
        const assistantContent = displayAssistantContent(message, {
          stripAutofix: stripAutofixAnswerJson,
          isResponding: true,
        });
        return (
          <AssistantMessageRow
            messageId={message.id}
            sessionKey={sessionKey}
            sourceRecordIds={message.sourceRecordIds}
            segmentId={message.segmentId}
            hookTurn={hookTurn}
            content={assistantContent}
            author={message.author}
            agentMessage={message.agentMessage}
            isStreaming={message.isStreaming}
            timestamp={message.timestamp}
            onBranchSession={boundBranchSession}
            showFooterActions={showAssistantActions}
            footerAlwaysVisible={assistantFooterAlwaysVisible}
            showBranchAction={showAssistantBranch}
            showAssistantFeedback={assistantFeedbackPromptId !== undefined}
            assistantFeedbackRating={assistantFeedbackRating}
            onAssistantFeedbackRate={boundFeedbackRate}
            isLocateFlashing={isLocateFlashing}
            customFooterInfo={assistantTurnFooterInfo}
            turnSources={turnSources}
            onSourceOpen={onSourceOpen}
            onQuoteReply={onQuoteReply}
          />
        );
      }
      case 'thinking':
        return (
          <ThinkingMessage
            content={message.content}
            author={message.author}
            isStreaming={message.isStreaming}
            fromSubagent={message.parentToolCallId !== undefined}
            timestamp={message.timestamp}
            isLocateFlashing={isLocateFlashing}
            generateContent={generateContent}
          />
        );
      case 'tool_group':
        if (
          questionTool &&
          !questionAnswer &&
          !extractText(questionTool)?.trim()
        ) {
          return null;
        }
        if (questionAnswer && questionTool) {
          if (!questionAnswer.answers.length && !questionAnswer.text.trim())
            return null;
          return (
            <QuestionAnswerMessage
              tool={questionTool}
              result={questionAnswer}
              isLocateFlashing={isLocateFlashing}
            />
          );
        }
        return (
          <ToolGroup
            tools={message.tools}
            sourceRecordIds={message.sourceRecordIds}
            onTurnOutputOpen={onTurnOutputOpen}
            onToolResultOpen={onToolResultOpen}
            thoughts={message.thoughts}
            compactSummary={compactMode && isSummaryRunId(message.id)}
            pendingApproval={pendingApproval}
            workspaceCwd={workspaceCwd}
            isLocateFlashing={isLocateFlashing}
            generateContent={generateContent}
          />
        );
      case 'plan':
        return (
          <PlanMessage
            id={message.id}
            todos={message.todos}
            isLocateFlashing={isLocateFlashing}
          />
        );
      case 'system':
        return (
          <SystemMessage
            content={message.content}
            variant={message.variant}
            source={message.source}
            data={message.data}
            images={message.images}
            files={message.files}
            onShowContextDetail={onShowContextDetail}
            onOpenMemoryFile={onOpenMemoryFile}
            onLocateBackgroundSource={onLocateBackgroundSource}
            onLocateReplyQuote={onLocateReplyQuote}
            onImagePreview={onImagePreview}
            onAttachmentPreview={onAttachmentPreview}
            showRetryHint={showRetryHint && message.retryable === true}
            onRetryClick={onRetryClick}
          />
        );
      case 'user_shell':
        return (
          <UserShellMessage
            command={message.command}
            output={message.output}
            status={message.status}
            exitCode={message.exitCode}
            signal={message.signal}
            aborted={message.aborted}
            timedOut={message.timedOut}
            truncated={message.truncated}
            durationMs={message.durationMs}
            cwd={message.cwd}
            originatorClientId={message.originatorClientId}
            executionId={message.executionId}
            error={message.error}
            actions={userShellActions}
          />
        );
      case 'btw':
        return (
          <BtwMessage
            question={message.question}
            answer={message.answer}
            isPending={message.isPending}
          />
        );
      case 'insight_progress':
        return (
          <InsightProgress
            progress={{
              stage: message.stage,
              progress: message.progress,
              detail: message.detail,
            }}
          />
        );
      case 'insight_ready':
        return (
          <InsightReady
            path={message.path}
            onInsightReportOpen={onInsightReportOpen}
          />
        );
      case 'insight_error':
        return (
          <div style={{ color: 'var(--error-color, #e06c75)' }}>
            {message.error}
          </div>
        );
      default:
        return null;
    }
  })();

  if (body === null) return null;

  // Isolate each message's render: a throw in Markdown/KaTeX/Mermaid/a tool
  // panel degrades to an inline notice rather than white-screening the whole
  // (embeddable) transcript. `resetKeys={[message]}` lets a streamed/edited/
  // retried update recover on its own; a stable broken message stays on the
  // fallback without looping.
  const safeBody = (
    <ErrorBoundary
      label={`message:${message.role}`}
      resetKeys={[message]}
      fallback={<MessageRenderError align={isUserStyled ? 'end' : 'start'} />}
    >
      {body}
    </ErrorBoundary>
  );

  // Re-enable text selection on every message row so users can long-press /
  // drag-select reply text. The blanket `html * { user-select: none }` in
  // standalone.css disables selection on UI chrome (native-app feel); this
  // attribute opts the message subtree back in, including descendants
  // (Markdown body, code blocks, tool panels, sub-messages).
  //
  // `display: contents` keeps this wrapper out of layout: several parents
  // (e.g. MessageTimestamp's chat row) are flex containers whose items used
  // to be the message body itself. A plain div here becomes the flex item
  // instead and shrinks to its content width, squeezing user chat bubbles
  // (whose max-width: 80% then resolves against the shrunken wrapper) so
  // even short messages wrap mid-word. The user-select re-enable rule
  // matches `[data-user-selectable] *`, so the boxless wrapper does not
  // affect it.
  const selectableSafeBody = (
    <div data-user-selectable="true" style={{ display: 'contents' }}>
      {safeBody}
      {hookTurn && message.role !== 'assistant' && (
        <div className="flex items-center pb-6 empty:hidden">
          <HookStatistics turn={hookTurn} />
        </div>
      )}
    </div>
  );

  if (message.role === 'assistant') {
    if (showAssistantActions) {
      return selectableSafeBody;
    }
    return (
      <MessageTimestamp timestamp={message.timestamp}>
        {selectableSafeBody}
      </MessageTimestamp>
    );
  }

  // The cancellation marker is a right-aligned, full-width turn-terminal row;
  // a hover timestamp would overlap its text, so skip the MessageTimestamp
  // wrapper. The data-user-selectable div is still applied for consistency.
  if (message.role === 'system' && message.source === 'prompt_cancelled') {
    return selectableSafeBody;
  }

  // A turn's identity is its leading user message's id, so the entry is
  // available as soon as the turn exists — including while it is still running.
  const turnCallsTurnId =
    openTurnCalls &&
    message.role === 'user' &&
    isTurnCallsPrompt(message.source, message.content)
      ? message.id
      : undefined;
  return (
    <MessageTimestamp
      timestamp={answerTimestamp ?? message.timestamp}
      hideTimestamp={
        message.role === 'system' &&
        (message.source === 'background_task_completed' ||
          message.source === 'background_notification_turn_started')
      }
      chatMode={isUserStyled}
      toolGroupSpacing={message.role === 'tool_group' && compactMode}
      copyText={
        isUserStyled && 'content' in message
          ? formatMessageWithReplyQuotesForPlainCopy(message.content)
          : undefined
      }
      copyTitle={t('common.copy')}
      onEdit={
        onEditUserMessage && !editingUserMessage
          ? openUserMessageEditor
          : undefined
      }
      editTitle={t('userMessage.edit')}
      onDelete={onDeleteMessage}
      deleteDisabled={deleteMessageDisabled}
      deleteTitle={t('messageDelete.entry')}
      onOpenTurnCalls={
        openTurnCalls && turnCallsTurnId
          ? () => openTurnCalls(turnCallsTurnId)
          : undefined
      }
      turnCallsTitle={t('turnCalls.open')}
      trailingAction={bookmarkAction}
    >
      {selectableSafeBody}
    </MessageTimestamp>
  );
}, areMessageItemPropsEqual);

// Aligns with the message it replaces: user messages are right-aligned bubbles,
// so the notice sits on the right too and still reads as that user turn's prompt
// (a left-aligned notice would look like it belongs to the previous turn's
// output). Assistant and other rows are left-aligned, matching their layout.
function MessageRenderError({ align }: { align: 'start' | 'end' }) {
  const { t } = useI18n();
  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        justifyContent: align === 'end' ? 'flex-end' : 'flex-start',
      }}
    >
      <span
        style={{
          color: 'var(--error-color, #e06c75)',
          fontSize: '0.85em',
          opacity: 0.85,
        }}
      >
        {t('message.renderError')}
      </span>
    </div>
  );
}

function areMessageItemPropsEqual(
  prev: MessageItemProps,
  next: MessageItemProps,
): boolean {
  if (prev.overflowKey !== next.overflowKey) return false;
  if (prev.pendingApproval?.id !== next.pendingApproval?.id) return false;
  if (prev.onShowContextDetail !== next.onShowContextDetail) return false;
  if (prev.onOpenMemoryFile !== next.onOpenMemoryFile) return false;
  if (prev.onLocateBackgroundSource !== next.onLocateBackgroundSource)
    return false;
  if (prev.onImagePreview !== next.onImagePreview) return false;
  if (prev.onAttachmentPreview !== next.onAttachmentPreview) return false;
  if (prev.onTurnOutputOpen !== next.onTurnOutputOpen) return false;
  if (prev.onToolResultOpen !== next.onToolResultOpen) return false;
  if (prev.userShellActions !== next.userShellActions) return false;
  if (prev.workspaceCwd !== next.workspaceCwd) return false;
  if (prev.showRetryHint !== next.showRetryHint) return false;
  if (prev.onRetryClick !== next.onRetryClick) return false;
  if (prev.sendFailed !== next.sendFailed) return false;
  if (prev.sendFailedStatus !== next.sendFailedStatus) return false;
  if (prev.onRetrySend !== next.onRetrySend) return false;
  if (prev.onEditUserMessage !== next.onEditUserMessage) return false;
  if (prev.onDeleteMessage !== next.onDeleteMessage) return false;
  if (prev.deleteMessageDisabled !== next.deleteMessageDisabled) return false;
  if (prev.onSubmitUserMessageEdit !== next.onSubmitUserMessageEdit)
    return false;
  if (prev.onInsightReportOpen !== next.onInsightReportOpen) return false;
  if (prev.onBranchSession !== next.onBranchSession) return false;
  if (prev.branchRecordId !== next.branchRecordId) return false;
  if (prev.showAssistantActions !== next.showAssistantActions) return false;
  if (
    prev.hookTurn?.sessionId !== next.hookTurn?.sessionId ||
    prev.hookTurn?.promptId !== next.hookTurn?.promptId ||
    prev.hookTurn?.recordId !== next.hookTurn?.recordId
  )
    return false;
  if (prev.assistantFooterAlwaysVisible !== next.assistantFooterAlwaysVisible)
    return false;
  if (prev.showAssistantBranch !== next.showAssistantBranch) return false;
  if (prev.assistantFeedbackTurnId !== next.assistantFeedbackTurnId)
    return false;
  if (prev.assistantFeedbackPromptId !== next.assistantFeedbackPromptId)
    return false;
  if (prev.assistantFeedbackRating !== next.assistantFeedbackRating)
    return false;
  if (prev.onAssistantFeedbackRate !== next.onAssistantFeedbackRate)
    return false;
  if (prev.isLocateFlashing !== next.isLocateFlashing) return false;
  if (prev.expandOnSearch !== next.expandOnSearch) return false;
  if (prev.generateContent !== next.generateContent) return false;
  if (prev.stripAutofixAnswerJson !== next.stripAutofixAnswerJson) return false;
  if (prev.onQuoteReply !== next.onQuoteReply) return false;
  if (prev.onLocateReplyQuote !== next.onLocateReplyQuote) return false;
  if (
    prev.turnSources !== next.turnSources ||
    prev.onSourceOpen !== next.onSourceOpen
  )
    return false;
  if (
    !areAssistantTurnFooterInfosEqual(
      prev.assistantTurnFooterInfo,
      next.assistantTurnFooterInfo,
    )
  ) {
    return false;
  }
  return areMessagesEqual(prev.message, next.message);
}

function areAssistantTurnFooterInfosEqual(
  prev?: WebShellAssistantTurnFooterRenderInfo,
  next?: WebShellAssistantTurnFooterRenderInfo,
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.turnId === next.turnId &&
    prev.message.id === next.message.id &&
    prev.message.content === next.message.content &&
    prev.message.isStreaming === next.message.isStreaming &&
    prev.message.timestamp === next.message.timestamp
  );
}

/** Re-parsed on every projection, so compared by what renders. */
function agentMessagesEqual(
  prev: DaemonAssistantMessage['agentMessage'],
  next: DaemonAssistantMessage['agentMessage'],
): boolean {
  if (prev === next) return true;
  if (!prev || !next) return false;
  return (
    prev.status === next.status &&
    prev.error === next.error &&
    prev.totalTokens === next.totalTokens &&
    prev.squadOutcome === next.squadOutcome &&
    prev.author?.squadName === next.author?.squadName &&
    prev.author?.memberSquadName === next.author?.memberSquadName &&
    (prev.steps ?? []).length === (next.steps ?? []).length &&
    (prev.steps ?? []).every(
      (step, index) =>
        step.title === next.steps?.[index]?.title &&
        step.status === next.steps?.[index]?.status,
    )
  );
}

function stableFilesEqual(
  prev: Extract<Message, { role: 'user' }>['files'] | undefined,
  next: Extract<Message, { role: 'user' }>['files'] | undefined,
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((file, index) => {
    const other = next[index];
    return (
      other !== undefined &&
      file.name === other.name &&
      file.mimeType === other.mimeType &&
      file.text === other.text &&
      file.attachmentId === other.attachmentId &&
      file.data === other.data
    );
  });
}

function areMessagesEqual(prev: Message, next: Message): boolean {
  if (prev === next) return true;
  if (prev.id !== next.id || prev.role !== next.role) return false;
  if (prev.timestamp !== next.timestamp) return false;
  if (
    prev.author?.name !== next.author?.name ||
    prev.author?.color !== next.author?.color
  )
    return false;
  switch (prev.role) {
    case 'user':
      return (
        next.role === 'user' &&
        (import.meta.env.MODE === 'transcript' ||
          stableJson(prev.skillActivation) ===
            stableJson(next.skillActivation)) &&
        prev.content === next.content &&
        prev.source === next.source &&
        stableImagesEqual(prev.images, next.images) &&
        stableFilesEqual(prev.files, next.files)
      );
    case 'assistant':
      return (
        next.role === 'assistant' &&
        stableJson(prev.sourceRecordIds) === stableJson(next.sourceRecordIds) &&
        prev.content === next.content &&
        prev.isStreaming === next.isStreaming &&
        prev.parentToolCallId === next.parentToolCallId &&
        agentMessagesEqual(prev.agentMessage, next.agentMessage)
      );
    case 'thinking':
      return (
        next.role === 'thinking' &&
        prev.content === next.content &&
        prev.isStreaming === next.isStreaming &&
        prev.parentToolCallId === next.parentToolCallId
      );
    case 'system':
      return (
        next.role === 'system' &&
        prev.content === next.content &&
        prev.variant === next.variant &&
        prev.retryable === next.retryable &&
        prev.source === next.source &&
        prev.data === next.data &&
        stableImagesEqual(prev.images, next.images)
      );
    case 'user_shell':
      return (
        next.role === 'user_shell' &&
        prev.command === next.command &&
        prev.output === next.output &&
        prev.cwd === next.cwd &&
        prev.status === next.status &&
        prev.exitCode === next.exitCode &&
        prev.signal === next.signal &&
        prev.aborted === next.aborted &&
        prev.timedOut === next.timedOut &&
        prev.truncated === next.truncated &&
        prev.durationMs === next.durationMs &&
        prev.originatorClientId === next.originatorClientId &&
        prev.executionId === next.executionId &&
        prev.error === next.error
      );
    case 'btw':
      return (
        next.role === 'btw' &&
        prev.question === next.question &&
        prev.answer === next.answer &&
        prev.isPending === next.isPending
      );
    case 'insight_progress':
      return (
        next.role === 'insight_progress' &&
        prev.stage === next.stage &&
        prev.progress === next.progress &&
        prev.detail === next.detail
      );
    case 'insight_ready':
      return next.role === 'insight_ready' && prev.path === next.path;
    case 'insight_error':
      return next.role === 'insight_error' && prev.error === next.error;
    case 'plan':
      return next.role === 'plan' && areTodosEqual(prev.todos, next.todos);
    case 'tool_group':
      return (
        next.role === 'tool_group' &&
        areToolGroupThoughtsEqual(prev.thoughts, next.thoughts) &&
        prev.tools.length === next.tools.length &&
        prev.tools.every((tool, index) =>
          areToolCallsEqual(tool, next.tools[index]),
        )
      );
    default:
      return false;
  }
}

function areTodosEqual(prev: TodoItem[], next: TodoItem[]): boolean {
  return (
    prev.length === next.length &&
    prev.every((todo, index) => {
      const other = next[index];
      return (
        other &&
        todo.id === other.id &&
        todo.content === other.content &&
        todo.status === other.status &&
        todo.priority === other.priority
      );
    })
  );
}

function areToolCallsEqual(
  prev: ACPToolCall,
  next: ACPToolCall | undefined,
): boolean {
  if (!next) return false;
  return (
    prev.callId === next.callId &&
    prev.toolName === next.toolName &&
    prev.status === next.status &&
    prev.subagentSessionReady === next.subagentSessionReady &&
    prev.title === next.title &&
    prev.kind === next.kind &&
    prev.startTime === next.startTime &&
    prev.endTime === next.endTime &&
    prev.answerTimestamp === next.answerTimestamp &&
    prev.subContent === next.subContent &&
    stableJson(prev.args) === stableJson(next.args) &&
    stableJson(prev.rawOutput) === stableJson(next.rawOutput) &&
    stableJson(prev.toolResult) === stableJson(next.toolResult) &&
    prev.wasCancelled === next.wasCancelled &&
    (import.meta.env.MODE === 'transcript' ||
      stableJson(prev.skillActivation) === stableJson(next.skillActivation)) &&
    stableJson(prev.locations) === stableJson(next.locations) &&
    stableJson(prev.content) === stableJson(next.content) &&
    areToolListsEqual(prev.subTools, next.subTools)
  );
}

function areToolGroupThoughtsEqual(
  prev: ToolGroupMessage['thoughts'],
  next: ToolGroupMessage['thoughts'],
): boolean {
  if (prev === next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every(
    (thought, index) =>
      thought.id === next[index]?.id &&
      thought.content === next[index]?.content &&
      thought.isStreaming === next[index]?.isStreaming &&
      thought.beforeToolCallId === next[index]?.beforeToolCallId &&
      thought.parentToolCallId === next[index]?.parentToolCallId,
  );
}

function areToolListsEqual(
  prev: ACPToolCall[] | undefined,
  next: ACPToolCall[] | undefined,
): boolean {
  if (!prev && !next) return true;
  if (!prev || !next || prev.length !== next.length) return false;
  return prev.every((tool, index) => areToolCallsEqual(tool, next[index]));
}

const jsonCache = new WeakMap<object, string>();

function stableImagesEqual(
  a:
    | Array<{
        data: string;
        mimeType: string;
        attachmentId?: string;
      }>
    | undefined,
  b:
    | Array<{
        data: string;
        mimeType: string;
        attachmentId?: string;
      }>
    | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (img, i) =>
      img.data === b[i].data &&
      img.mimeType === b[i].mimeType &&
      img.attachmentId === b[i].attachmentId,
  );
}

function stableJson(value: unknown): string {
  if (value === undefined) return '';
  if (value !== null && typeof value === 'object') {
    let cached = jsonCache.get(value);
    if (cached !== undefined) return cached;
    try {
      cached = JSON.stringify(value);
    } catch {
      cached = String(value);
    }
    jsonCache.set(value, cached);
    return cached;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
