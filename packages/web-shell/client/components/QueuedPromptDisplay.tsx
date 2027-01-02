/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { PromptFile, PromptImage } from '../adapters/promptTypes';
import type { AttachmentPreviewRequest } from '../adapters/messageTypes';
import type {
  DaemonInputAnnotation,
  PromptContentBlock,
} from '@qwen-code/sdk/daemon';
import { GripVerticalIcon, PlayIcon } from 'lucide-react';
import { Fragment, type PointerEvent, useState } from 'react';
import deleteIconUrl from '../assets/icons/delete.svg';
import editIconUrl from '../assets/icons/edit.svg';
import insertIconUrl from '../assets/icons/insert.svg';
import queueIconUrl from '../assets/icons/queue.svg';
import sendNowIconUrl from '../assets/icons/send-now.svg';
import type { getTranslator } from '../i18n';
import type { PromptLinkSubmissionMeta } from '../hooks/use-prompt-link-attribution';
import { isCommandPrompt } from '../utils/localCommandQueue';
import type { QueuedShellCommand } from '../hooks/use-queued-shell-commands';
import { parseAsyncUserReply } from '@qwen-code/qwen-code-core/utils/async-user-reply.js';
import {
  useWebShellCustomization,
  type UserMessageContentParser,
  type WebShellComposerTag,
} from '../customization';
import {
  parseUserMessageContentSafely,
  splitComposerTagContentByAnnotations,
} from '../utils/composerTag';
import { cssUrlVar } from '../utils/cssUrlVar';
import {
  formatReplyQuotePreview,
  parseReplyQuotesFromMessage,
} from '../utils/reply-quote';
import { ReadonlyComposerTag } from './messages/UserMessage';
import { FileTypeIcon } from './FileTypeIcon';
import { isSafeImageSrc } from './messages/Markdown';
import styles from './QueuedPromptDisplay.module.css';

const MAX_QUEUED_PROMPT_PREVIEW_CHARS = 240;

type QueuedPromptPreviewPart =
  | { type: 'text'; text: string }
  | {
      type: 'tag';
      tag: WebShellComposerTag;
      preserveCustomKindLabel: boolean;
    };

function getTagDisplayText(tag: WebShellComposerTag): string {
  return tag.value?.trim() || tag.label?.trim() || tag.id;
}

function getQueuedPromptParts(
  prompt: QueuedPrompt,
  parser: UserMessageContentParser | undefined,
): QueuedPromptPreviewPart[] {
  const parsedQuotes = parseReplyQuotesFromMessage(prompt.text);
  const effectiveText =
    parsedQuotes.quotes.length > 0
      ? parsedQuotes.body ||
        formatReplyQuotePreview(parsedQuotes.quotes[0]!.text, 64)
      : prompt.text;
  const effectiveAnnotations =
    parsedQuotes.quotes.length > 0 && prompt.inputAnnotations?.length
      ? prompt.inputAnnotations
          .map((annotation) => ({
            ...annotation,
            start: annotation.start - parsedQuotes.bodyStartOffset,
            end: annotation.end - parsedQuotes.bodyStartOffset,
          }))
          .filter(
            (annotation) =>
              annotation.start >= 0 &&
              annotation.end <= parsedQuotes.body.length,
          )
      : prompt.inputAnnotations;
  const quotePrefixPart: QueuedPromptPreviewPart[] =
    parsedQuotes.quotes.length > 0 && parsedQuotes.body
      ? [
          {
            type: 'text',
            text: `“${formatReplyQuotePreview(parsedQuotes.quotes[0]!.text, 28)}” `,
          },
        ]
      : [];

  if (effectiveAnnotations && effectiveAnnotations.length > 0) {
    return [
      ...quotePrefixPart,
      ...splitComposerTagContentByAnnotations(
        effectiveText,
        effectiveAnnotations,
      ).map(
        (segment): QueuedPromptPreviewPart =>
          segment.type === 'text'
            ? segment
            : {
                type: 'tag',
                tag: segment.tag,
                preserveCustomKindLabel: true,
              },
      ),
    ];
  }

  const parsed = parseUserMessageContentSafely(
    effectiveText,
    parser,
    '[WebShell] failed to parse queued prompt content',
    { requireSourcePreservation: true },
  );
  if (!parsed)
    return [...quotePrefixPart, { type: 'text', text: effectiveText }];
  return [
    ...quotePrefixPart,
    ...parsed.map(
      (part): QueuedPromptPreviewPart =>
        part.type === 'text'
          ? part
          : { type: 'tag', tag: part.tag, preserveCustomKindLabel: false },
    ),
  ];
}

function truncateQueuedPromptParts(parts: readonly QueuedPromptPreviewPart[]): {
  parts: QueuedPromptPreviewPart[];
  truncated: boolean;
} {
  const preview: QueuedPromptPreviewPart[] = [];
  let remaining = MAX_QUEUED_PROMPT_PREVIEW_CHARS;
  let truncated = false;

  for (const part of parts) {
    if (part.type === 'tag') {
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const visibleLength = getTagDisplayText(part.tag).length;
      if (visibleLength > remaining) {
        truncated = true;
        break;
      }
      preview.push(part);
      remaining -= visibleLength;
      continue;
    }

    let text = part.text.replace(/\s+/g, ' ');
    if (preview.length === 0) text = text.trimStart();
    if (!text) continue;
    if (text.length > remaining) {
      if (remaining > 0)
        preview.push({ type: 'text', text: text.slice(0, remaining) });
      truncated = true;
      break;
    }
    preview.push({ type: 'text', text });
    remaining -= text.length;
  }

  const last = preview[preview.length - 1];
  if (last?.type === 'text') {
    const text = last.text.trimEnd();
    if (text) last.text = text;
    else preview.pop();
  }
  return { parts: preview, truncated };
}

export interface QueuedPrompt {
  submittedPrompt?: string;
  suppressInputHistory?: boolean;
  promptLink?: PromptLinkSubmissionMeta;
  id: number;
  sessionId?: string;
  text: string;
  images?: PromptImage[];
  files?: PromptFile[];
  extraBlocks?: PromptContentBlock[];
  inputAnnotations?: DaemonInputAnnotation[];
  onComplete?: () => void;
  onAdmitted?: () => void;
  onRemoved?: () => void;
  restoreToDraft?: boolean;
  serverPromptId?: string;
  serverState?: 'submitting' | 'queued' | 'running';
  /**
   * The pending-prompts refresh sequence at the moment a submit body bound
   * this row to `serverPromptId`; a bind the sync performed itself leaves it
   * unset. A flight dispatched before that binding may have been served
   * before the daemon admitted the prompt, so its snapshot can omit the row
   * without the row having been removed: the sync's retention filter keeps a
   * row bound at or after that flight's dispatch.
   */
  boundAtSeq?: number;
  /**
   * Provenance, not state: the daemon refused this message once with
   * `session_idle`. A row carrying it is confirmed against a pending-prompt
   * snapshot when it is eventually submitted — immediately, or later when a
   * hold lifts and the drain releases it — instead of being echoed on the
   * activity mirror's say-so, which another client's queued prompt can lag.
   */
  resubmittedAfterIdleRejection?: boolean;
  midTurnState?: 'submitting' | 'queued';
  midTurnMessageId?: string;
  midTurnFailedAction?: 'delete' | 'edit';
  sendNowState?: 'sending' | 'requested';
  isInserting?: boolean;
  isEditing?: boolean;
  isRemoving?: boolean;
  payloadCompleteness?: 'complete' | 'summary-only';
  statusLabel?: string;
  statusTone?: 'default' | 'loading' | 'danger';
  notice?: string;
  dataState?: string;
  canEdit?: boolean;
  canDelete?: boolean;
  editLabel?: string;
  deleteLabel?: string;
  deleteShowLabel?: boolean;
  actionsDisabled?: boolean;
}

export interface QueuedPromptBanner {
  title: string;
  notice?: string;
  action?: {
    label: string;
    disabled?: boolean;
    onClick: () => void | Promise<void>;
  };
}

export interface QueuedPromptInlineEditor {
  promptId: number;
  value: string;
  ariaLabel: string;
  statusLabel?: string;
  quotePreviews?: readonly string[];
  saveLabel: string;
  cancelLabel: string;
  saveDisabled?: boolean;
  cancelDisabled?: boolean;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
}

export type ReorderQueuedPrompt = (
  messageId: string,
  targetId: string,
  position: 'before' | 'after',
) => Promise<void>;

export function QueuedPromptDisplay({
  prompts,
  shellCommands = [],
  t,
  ariaLabel,
  paused = false,
  empty = false,
  banner,
  inlineEditor,
  error,
  sendNowDisabled = false,
  showTurnScopeBadge = true,
  canMutateMidTurn = false,
  canInsertMidTurn = true,
  canSendMidTurnNow = false,
  shellCommandEnabled = true,
  onDelete,
  onInsert,
  onSendNow,
  onReorder,
  onEdit,
  onShellCommandDelete,
  onShellCommandEdit,
  onImagePreview,
  onAttachmentPreview,
}: {
  prompts: readonly QueuedPrompt[];
  shellCommands?: readonly QueuedShellCommand[];
  t: ReturnType<typeof getTranslator>;
  ariaLabel?: string;
  paused?: boolean;
  empty?: boolean;
  banner?: QueuedPromptBanner;
  inlineEditor?: QueuedPromptInlineEditor;
  error?: string;
  sendNowDisabled?: boolean;
  showTurnScopeBadge?: boolean;
  canMutateMidTurn?: boolean;
  canInsertMidTurn?: boolean;
  /** Whether `!`-prefixed prompts are shell commands on this daemon. */
  shellCommandEnabled?: boolean;
  /** The daemon can deliver queued mid-turn messages on request. */
  canSendMidTurnNow?: boolean;
  onDelete: (id: number) => void;
  onInsert?: (id: number) => void;
  onSendNow?: (id: number) => void | Promise<void>;
  onReorder?: ReorderQueuedPrompt;
  onEdit: (id: number) => void;
  onShellCommandDelete?: (id: number) => void;
  onShellCommandEdit?: (id: number) => void;
  onImagePreview?: (src: string, alt?: string) => void;
  onAttachmentPreview?: (file: AttachmentPreviewRequest) => void;
}) {
  const {
    parseUserMessageContent,
    composerTagIcons,
    renderComposerTag,
    renderComposerTagTooltip,
    onComposerTagClick,
  } = useWebShellCustomization();
  const [pendingAction, setPendingAction] = useState<QueuedPrompt | null>(null);
  const [drag, setDrag] = useState<{
    pointerId: number;
    prompts: readonly QueuedPrompt[];
    from: number;
    to: number;
  } | null>(null);
  if (prompts.length === 0 && shellCommands.length === 0 && !banner && !error)
    return null;
  const queued = prompts.filter(
    (prompt) => prompt.midTurnState === 'queued' && prompt.midTurnMessageId,
  );
  const first = queued[0];
  const sendAll = queued.length > 1;
  const sendingNow =
    canSendMidTurnNow &&
    queued.some((prompt) => prompt.sendNowState === 'sending');
  const sendNowPending =
    canSendMidTurnNow &&
    !sendingNow &&
    queued.some((prompt) => prompt.sendNowState === 'requested');
  const queueBusy =
    pendingAction !== null && pendingAction.sessionId === first?.sessionId;
  const actionDisabled =
    sendNowDisabled ||
    queueBusy ||
    sendingNow ||
    queued.some(
      (prompt) =>
        prompt.actionsDisabled ||
        prompt.isEditing ||
        prompt.isRemoving ||
        prompt.isInserting ||
        prompt.serverState === 'submitting' ||
        prompt.serverState === 'running',
    );
  const runAction = async (
    prompt: QueuedPrompt,
    action: () => void | Promise<void>,
  ) => {
    setPendingAction(prompt);
    try {
      await action();
    } finally {
      setPendingAction((current) => (current === prompt ? null : current));
    }
  };
  const canDrag = canMutateMidTurn && onReorder && sendAll && !actionDisabled;
  const activeDrag = canDrag && drag?.prompts === prompts ? drag : null;
  const startDrag = (event: PointerEvent<HTMLElement>) => {
    if (!canDrag || activeDrag || !event.isPrimary || event.button !== 0)
      return;
    const target = event.target as Element;
    if (target.closest('button, a, img, [role="button"]')) return;
    const row = target.closest<HTMLElement>('[data-queue-index]');
    if (!row) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const from = Number(row.dataset.queueIndex);
    setDrag({ pointerId: event.pointerId, prompts, from, to: -1 });
  };
  const trackDrag = (event: PointerEvent<HTMLElement>) => {
    if (!activeDrag || activeDrag.pointerId !== event.pointerId || !onReorder)
      return;
    const { from } = activeDrag;
    const gap = parseFloat(getComputedStyle(event.currentTarget).rowGap);
    const rows =
      event.currentTarget.querySelectorAll<HTMLElement>('[data-queue-index]');
    const to = Array.from(rows).findIndex((row, index) => {
      if (index === from) return false;
      const { left, right, top, bottom } = row.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right) return false;
      // Include the gap on the side where the insertion line is drawn.
      return index < from
        ? event.clientY >= top - gap && event.clientY < bottom
        : event.clientY > top && event.clientY <= bottom + gap;
    });
    if (event.type === 'pointermove') {
      if (to !== activeDrag.to) setDrag({ ...activeDrag, to });
      return;
    }
    setDrag(null);
    const source = queued[from];
    const messageId = source?.midTurnMessageId;
    const targetId = queued[to]?.midTurnMessageId;
    if (!messageId || !targetId) return;
    void runAction(source, () =>
      onReorder(messageId, targetId, from > to ? 'before' : 'after'),
    );
  };
  const cancelDrag = (event: PointerEvent<HTMLElement>) => {
    if (drag?.pointerId === event.pointerId) setDrag(null);
  };
  const sendButtonLabel = sendingNow
    ? t('queue.sendingNow')
    : t(sendAll ? 'queue.sendAll' : 'queue.sendNow');
  const sendButton =
    canMutateMidTurn && canSendMidTurnNow && onSendNow && first ? (
      <button
        type="button"
        className={styles.queuedPromptAction}
        onClick={() => runAction(first, () => onSendNow(first.id))}
        disabled={actionDisabled}
        aria-label={sendButtonLabel}
        title={
          actionDisabled ? t('queue.submittingDisabled') : t('queue.sendNowTip')
        }
      >
        {sendingNow ? (
          <span className={styles.queuedPromptSpinner} aria-hidden="true" />
        ) : (
          <span
            className={styles.queuedPromptActionIcon}
            style={cssUrlVar('--queued-icon-url', sendNowIconUrl)}
            aria-hidden="true"
          />
        )}
        {sendButtonLabel}
      </button>
    ) : null;
  const latestPrompt = prompts[prompts.length - 1];
  const showQueueShortcuts =
    latestPrompt !== undefined &&
    latestPrompt.midTurnState === undefined &&
    latestPrompt.serverState !== 'submitting' &&
    latestPrompt.serverState !== 'running' &&
    latestPrompt.canEdit !== false &&
    latestPrompt.dataState === undefined &&
    latestPrompt.statusLabel === undefined &&
    !latestPrompt.isEditing &&
    !latestPrompt.isRemoving &&
    !latestPrompt.isInserting &&
    latestPrompt.payloadCompleteness !== 'summary-only' &&
    !parseAsyncUserReply(latestPrompt.text);
  const Root = ariaLabel ? 'section' : 'div';

  return (
    <Root
      aria-label={ariaLabel}
      className={styles.queuedPrompts}
      data-web-shell-queued-prompts=""
      data-queue-paused={paused ? 'true' : undefined}
      data-queue-empty={empty ? 'true' : undefined}
      onPointerDown={startDrag}
      onPointerMove={trackDrag}
      onPointerUp={trackDrag}
      onPointerCancel={cancelDrag}
      onLostPointerCapture={cancelDrag}
    >
      {banner && (
        <>
          <div className={styles.queuedPrompt}>
            {prompts.length === 0 && (
              <span className={styles.queuedPromptIcon} aria-hidden="true">
                <span
                  className={styles.queuedPromptMaskIcon}
                  style={cssUrlVar('--queued-icon-url', queueIconUrl)}
                />
              </span>
            )}
            <span className={styles.queuedPromptText}>{banner.title}</span>
            {banner.action && (
              <span className={styles.queuedPromptActions}>
                <button
                  type="button"
                  className={styles.queuedPromptAction}
                  disabled={banner.action.disabled}
                  onClick={() => void banner.action!.onClick()}
                >
                  <PlayIcon size={13} aria-hidden="true" />
                  {banner.action.label}
                </button>
              </span>
            )}
          </div>
          {banner.notice && (
            <div className={styles.queuedPromptNotice}>{banner.notice}</div>
          )}
        </>
      )}
      {sendAll && sendButton && (
        <div className={styles.queuedPrompt}>
          <span className={styles.queuedPromptText}>
            {t('queue.midTurnCount', { count: queued.length })}
          </span>
          {sendButton}
        </div>
      )}
      {prompts.map((prompt) => {
        if (inlineEditor?.promptId === prompt.id) {
          return (
            <Fragment key={prompt.id}>
              <div
                className={styles.queuedPromptEdit}
                data-queue-state={prompt.dataState}
              >
                {inlineEditor.quotePreviews &&
                  inlineEditor.quotePreviews.length > 0 && (
                    <div className={styles.queuedPromptEditQuotes}>
                      {inlineEditor.quotePreviews.map((quote, index) => (
                        <div
                          key={index}
                          className={styles.queuedPromptEditQuote}
                        >
                          {quote}
                        </div>
                      ))}
                    </div>
                  )}
                <textarea
                  aria-label={inlineEditor.ariaLabel}
                  rows={2}
                  autoFocus
                  className={styles.queuedPromptEditInput}
                  value={inlineEditor.value}
                  onChange={(event) =>
                    inlineEditor.onChange(event.target.value)
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      inlineEditor.onCancel();
                    }
                  }}
                />
                <div className={styles.queuedPromptEditFooter}>
                  <span className={styles.queuedPromptEditStatus}>
                    {inlineEditor.statusLabel ?? ''}
                  </span>
                  <span className={styles.queuedPromptActions}>
                    <button
                      type="button"
                      className={`${styles.queuedPromptAction} ${styles.queuedPromptActionPrimary}`}
                      disabled={inlineEditor.saveDisabled}
                      onClick={inlineEditor.onSave}
                    >
                      {inlineEditor.saveLabel}
                    </button>
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      disabled={inlineEditor.cancelDisabled}
                      onClick={inlineEditor.onCancel}
                    >
                      {inlineEditor.cancelLabel}
                    </button>
                  </span>
                </div>
              </div>
              {prompt.notice && (
                <div className={styles.queuedPromptNotice}>{prompt.notice}</div>
              )}
            </Fragment>
          );
        }
        const reply = parseAsyncUserReply(prompt.text);
        const preview = truncateQueuedPromptParts(
          reply
            ? [{ type: 'text', text: reply.text }]
            : getQueuedPromptParts(prompt, parseUserMessageContent),
        );
        const safeImages = (prompt.images ?? []).flatMap((image, index) => {
          const src = `data:${image.media_type};base64,${image.data}`;
          return isSafeImageSrc(src) ? [{ index, src }] : [];
        });
        const imageCount = safeImages.length;
        const fileCount = prompt.files?.length ?? 0;
        const attachmentLabel = [
          imageCount > 0 ? t('queue.imageCount', { count: imageCount }) : '',
          fileCount > 0 ? t('queue.fileCount', { count: fileCount }) : '',
        ]
          .filter(Boolean)
          .join(', ');
        const isSubmitting = prompt.serverState === 'submitting';
        const isQueued = prompt.serverState === 'queued';
        const isRunning = prompt.serverState === 'running';
        const isMidTurnPending = prompt.midTurnState !== undefined;
        const isMidTurnLocked =
          prompt.midTurnState === 'submitting' ||
          (prompt.midTurnState === 'queued' && !prompt.midTurnMessageId);
        const isSummaryOnly = prompt.payloadCompleteness === 'summary-only';
        const showActions = !isMidTurnPending || canMutateMidTurn;
        const isRemoving = prompt.isRemoving === true;
        const isInserting = prompt.isInserting === true;
        const canInsert =
          Boolean(onInsert) &&
          canMutateMidTurn &&
          canInsertMidTurn &&
          prompt.serverState === undefined &&
          prompt.serverPromptId === undefined &&
          !isMidTurnPending &&
          imageCount === 0 &&
          fileCount === 0 &&
          (prompt.inputAnnotations?.length ?? 0) === 0;
        const hasStateSpinner =
          prompt.statusTone === 'loading' ||
          isSubmitting ||
          prompt.midTurnState === 'submitting' ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        const isDangerState = prompt.statusTone === 'danger';
        const isBusy =
          isSubmitting ||
          isRunning ||
          isMidTurnLocked ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        const queueIndex = queued.indexOf(prompt);
        const draggable = canDrag && queueIndex >= 0;
        const isEditDisabled =
          Boolean(prompt.actionsDisabled) ||
          isBusy ||
          isSummaryOnly ||
          (queueBusy && isMidTurnPending);
        const isDeleteDisabled =
          Boolean(prompt.actionsDisabled) ||
          (queueBusy && isMidTurnPending) ||
          isRunning ||
          isMidTurnLocked ||
          prompt.isEditing === true ||
          isRemoving ||
          isInserting;
        const editAriaLabel = prompt.editLabel ?? t('queue.edit');
        const deleteAriaLabel = prompt.deleteLabel ?? t('queue.delete');
        let editTitle = prompt.editLabel ?? t('queue.editTip');
        if (isEditDisabled) {
          editTitle = isSummaryOnly
            ? t('queue.summaryEditDisabled')
            : t('queue.submittingDisabled');
        }
        const deleteTitle = isDeleteDisabled
          ? t('queue.submittingDisabled')
          : (prompt.deleteLabel ?? t('queue.deleteTip'));
        const resolvedStatusLabel =
          prompt.statusLabel ??
          (isRemoving
            ? t('queue.removing')
            : prompt.isEditing
              ? t('queue.editing')
              : isInserting
                ? t('queue.inserting')
                : isMidTurnPending
                  ? t('queue.midTurnQueued')
                  : isQueued
                    ? t('queue.serverQueued')
                    : isSubmitting
                      ? t('queue.submitting')
                      : undefined);
        const showInlineSendNow = Boolean(
          !sendAll && prompt === first && sendButton,
        );
        const showDelete = showActions && prompt.canDelete !== false;
        const showEdit = showActions && prompt.canEdit !== false;
        const hasAnyAction =
          showActions &&
          (canInsert || showInlineSendNow || showDelete || showEdit);
        return (
          <Fragment key={prompt.id}>
            <div
              className={styles.queuedPrompt}
              data-queue-state={prompt.dataState}
              data-queue-index={draggable ? queueIndex : undefined}
              data-dragging={activeDrag?.from === queueIndex || undefined}
              data-drop={
                draggable && activeDrag?.to === queueIndex
                  ? activeDrag.from > queueIndex
                    ? 'before'
                    : 'after'
                  : undefined
              }
              title={draggable ? t('queue.dragToReorder') : undefined}
            >
              <span className={styles.queuedPromptIcon} aria-hidden="true">
                {draggable ? (
                  <GripVerticalIcon size={16} />
                ) : (
                  <span
                    className={styles.queuedPromptMaskIcon}
                    style={cssUrlVar('--queued-icon-url', queueIconUrl)}
                  />
                )}
              </span>
              {showTurnScopeBadge &&
                sendAll &&
                sendButton &&
                queued.length < prompts.length &&
                queueIndex >= 0 && <span>{t('queue.thisTurn')}</span>}
              <span className={styles.queuedPromptText}>
                {preview.parts.map((part, index) =>
                  part.type === 'text' ? (
                    <Fragment key={index}>{part.text}</Fragment>
                  ) : (
                    <ReadonlyComposerTag
                      key={`${part.tag.id}:${index}`}
                      tag={part.tag}
                      composerTagIcons={composerTagIcons}
                      renderComposerTag={renderComposerTag}
                      renderComposerTagTooltip={renderComposerTagTooltip}
                      onComposerTagClick={onComposerTagClick}
                      preserveCustomKindLabel={part.preserveCustomKindLabel}
                    />
                  ),
                )}
                {preview.truncated ? '...' : null}
              </span>
              {imageCount > 0 || fileCount > 0 ? (
                <span
                  className={styles.queuedPromptImages}
                  aria-label={attachmentLabel}
                  title={attachmentLabel}
                >
                  {safeImages.map(({ index, src }) => {
                    const alt = t('user.uploadedImage', { index: index + 1 });
                    return (
                      <img
                        key={index}
                        className={`${styles.queuedPromptImage}${
                          onImagePreview
                            ? ` ${styles.queuedPromptImageInteractive}`
                            : ''
                        }`}
                        src={src}
                        alt={alt}
                        role={onImagePreview ? 'button' : undefined}
                        tabIndex={onImagePreview ? 0 : undefined}
                        onClick={
                          onImagePreview
                            ? () => onImagePreview(src, alt)
                            : undefined
                        }
                        onKeyDown={
                          onImagePreview
                            ? (event) => {
                                if (event.key !== 'Enter' && event.key !== ' ')
                                  return;
                                event.preventDefault();
                                onImagePreview(src, alt);
                              }
                            : undefined
                        }
                      />
                    );
                  })}
                  {prompt.files?.map((file, index) => {
                    const chipContent = (
                      <>
                        <FileTypeIcon
                          name={file.name}
                          mimeType={file.media_type}
                          size={14}
                          aria-hidden="true"
                        />
                        <span>{file.name}</span>
                      </>
                    );
                    if (!onAttachmentPreview) {
                      return (
                        <span
                          key={`${file.name}-${index}`}
                          className={styles.queuedPromptFile}
                          title={file.name}
                        >
                          {chipContent}
                        </span>
                      );
                    }
                    const previewable =
                      file.data !== undefined ||
                      file.text !== undefined ||
                      Boolean(file.attachmentId);
                    return (
                      <button
                        key={`${file.name}-${index}`}
                        type="button"
                        className={styles.queuedPromptFile}
                        disabled={!previewable}
                        title={file.name}
                        onClick={() =>
                          onAttachmentPreview({
                            name: file.name,
                            mimeType: file.media_type,
                            ...(file.data !== undefined
                              ? { data: file.data }
                              : {}),
                            ...(file.text !== undefined
                              ? { text: file.text }
                              : {}),
                            ...(file.attachmentId
                              ? { attachmentId: file.attachmentId }
                              : {}),
                          })
                        }
                      >
                        {chipContent}
                      </button>
                    );
                  })}
                </span>
              ) : null}
              {resolvedStatusLabel ? (
                <span
                  className={`${styles.queuedPromptState}${
                    hasStateSpinner ? ` ${styles.queuedPromptStateLoading}` : ''
                  }${isDangerState ? ` ${styles.queuedPromptStateDanger}` : ''}`}
                  role="status"
                >
                  {hasStateSpinner && (
                    <span className={styles.queuedPromptSpinner} />
                  )}
                  <span className={styles.queuedPromptStateLabel}>
                    {resolvedStatusLabel}
                  </span>
                </span>
              ) : null}
              {hasAnyAction && (
                <span className={styles.queuedPromptActions}>
                  {canInsert && onInsert && (
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      onClick={() => onInsert(prompt.id)}
                      disabled={
                        isBusy ||
                        isCommandPrompt(prompt.text, shellCommandEnabled)
                      }
                      aria-label={t('queue.insert')}
                      title={
                        isCommandPrompt(prompt.text, shellCommandEnabled)
                          ? t('queue.insertCommandDisabled')
                          : isBusy
                            ? t('queue.submittingDisabled')
                            : t('queue.insertTip')
                      }
                    >
                      <span
                        className={styles.queuedPromptActionIcon}
                        style={cssUrlVar('--queued-icon-url', insertIconUrl)}
                        aria-hidden="true"
                      />
                      {t('queue.insert')}
                    </button>
                  )}
                  {showInlineSendNow && sendButton}
                  {showDelete && (
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      onClick={() => onDelete(prompt.id)}
                      disabled={isDeleteDisabled}
                      aria-label={deleteAriaLabel}
                      title={deleteTitle}
                    >
                      <span
                        className={styles.queuedPromptActionIcon}
                        style={cssUrlVar('--queued-icon-url', deleteIconUrl)}
                        aria-hidden="true"
                      />
                      {prompt.deleteShowLabel ? deleteAriaLabel : null}
                    </button>
                  )}
                  {showEdit && (
                    <button
                      type="button"
                      className={styles.queuedPromptAction}
                      onClick={() => onEdit(prompt.id)}
                      disabled={isEditDisabled || !!reply}
                      aria-label={editAriaLabel}
                      title={reply ? undefined : editTitle}
                    >
                      <span
                        className={styles.queuedPromptActionIcon}
                        style={cssUrlVar('--queued-icon-url', editIconUrl)}
                        aria-hidden="true"
                      />
                    </button>
                  )}
                </span>
              )}
            </div>
            {prompt.notice && (
              <div className={styles.queuedPromptNotice}>{prompt.notice}</div>
            )}
          </Fragment>
        );
      })}
      {sendNowPending && (
        <div
          className={styles.queuedPromptNotice}
          data-web-shell-send-now-pending=""
          role="status"
        >
          <span className={styles.queuedPromptSpinner} aria-hidden="true" />
          <span>{t('queue.sendNowPending')}</span>
        </div>
      )}
      {shellCommands.map((queued) => (
        <div
          key={`shell-${queued.id}`}
          className={styles.queuedPrompt}
          data-web-shell-queued-shell-command=""
        >
          <span className={styles.queuedShellBadge} aria-hidden="true">
            !
          </span>
          <button
            type="button"
            className={styles.queuedShellCommandEdit}
            onClick={() => onShellCommandEdit?.(queued.id)}
            disabled={!onShellCommandEdit}
            aria-label={`${t('queue.shellEdit')}: ${queued.command}`}
            title={t('queue.shellEditTip')}
          >
            <span className={styles.queuedPromptText}>{queued.command}</span>
          </button>
          <span className={styles.queuedPromptActions}>
            <button
              type="button"
              className={styles.queuedPromptAction}
              onClick={() => onShellCommandDelete?.(queued.id)}
              disabled={!onShellCommandDelete}
              aria-label={`${t('queue.shellDelete')}: ${queued.command}`}
              title={t('queue.shellDeleteTip')}
            >
              <span
                className={styles.queuedPromptActionIcon}
                style={cssUrlVar('--queued-icon-url', deleteIconUrl)}
                aria-hidden="true"
              />
            </button>
          </span>
        </div>
      ))}
      {error && (
        <div role="alert" className={styles.queuedPromptError}>
          {error}
        </div>
      )}
      {showQueueShortcuts ? (
        <div className={styles.queuedHint}>{t('queue.footer')}</div>
      ) : null}
    </Root>
  );
}
