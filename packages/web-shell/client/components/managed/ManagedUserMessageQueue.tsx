import { useState } from 'react';
import {
  ListOrderedIcon,
  PencilIcon,
  PlayIcon,
  SendHorizontalIcon,
  Trash2Icon,
} from 'lucide-react';
import { useI18n } from '../../i18n';
import {
  exceedsExpandedPromptLength,
  expandPromptWithReplyQuotes,
  formatReplyQuotePreview,
  MAX_QUOTED_PROMPT_LENGTH,
  parseReplyQuotesFromMessage,
} from '../../utils/reply-quote';
import { Button } from '../ui/button';
import composerStatusStackStyles from '../ComposerStatusStack.module.css';
import type { ManagedInputBlock } from './managed-agent-provider';
import type {
  ManagedUserMessageCommand,
  ManagedUserMessageSnapshot,
} from './use-managed-user-messages';

export function ManagedUserMessageQueue({
  snapshot,
  command,
  active = false,
  docked = false,
}: {
  snapshot: ManagedUserMessageSnapshot;
  command: (command: ManagedUserMessageCommand) => Promise<void>;
  active?: boolean;
  docked?: boolean;
}) {
  const { t } = useI18n();
  const [editing, setEditing] = useState<{
    id: string;
    revision: number;
    text: string;
  }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (operation: ManagedUserMessageCommand) => {
    setBusy(true);
    setError(undefined);
    try {
      await command(operation);
      setEditing(undefined);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  if (!snapshot.messages.length && !snapshot.paused) return null;
  const activeEditing =
    editing &&
    snapshot.messages.some(
      (message) => message.id === editing.id && message.state === 'queued',
    )
      ? editing
      : undefined;
  const queuedCount = snapshot.messages.filter(
    (message) => message.state === 'queued',
  ).length;
  const canSendNow = active && !snapshot.paused && queuedCount > 0;
  const hasBlocked = snapshot.messages.some(
    (message) => message.state === 'recovery_blocked',
  );
  const isEmptyPaused = snapshot.paused && snapshot.messages.length === 0;
  const headerLabel = isEmptyPaused
    ? t('managed.queue.pausedTitle')
    : `${t('managed.queue.title')}${snapshot.paused ? ` · ${t('managed.queue.paused')}` : ''}`;
  const content = (
    <section
      aria-label={t(
        isEmptyPaused ? 'managed.queue.pausedTitle' : 'managed.queue.title',
      )}
      data-web-shell-queued-prompts=""
      data-queue-paused={snapshot.paused ? 'true' : undefined}
      data-queue-empty={isEmptyPaused ? 'true' : undefined}
      className="flex flex-col gap-1.5 px-3 py-2 text-xs text-foreground"
    >
      <div className="flex min-h-6 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <ListOrderedIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="truncate">{headerLabel}</span>
        </div>
        {(snapshot.paused || canSendNow) && (
          <div className="flex shrink-0 items-center gap-1.5">
            {snapshot.paused && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={busy || hasBlocked}
                onClick={() => void run({ action: 'resume' })}
              >
                <PlayIcon className="size-3" aria-hidden="true" />
                {t(
                  isEmptyPaused
                    ? 'managed.queue.resumeEmpty'
                    : 'managed.queue.resume',
                )}
              </Button>
            )}
            {canSendNow && (
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={busy || Boolean(activeEditing)}
                onClick={() => void run({ action: 'send_now' })}
              >
                <SendHorizontalIcon className="size-3" aria-hidden="true" />
                {t(queuedCount > 1 ? 'queue.sendAll' : 'queue.sendNow')}
              </Button>
            )}
          </div>
        )}
      </div>
      {isEmptyPaused && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t('managed.queue.emptyPausedNotice')}
        </p>
      )}
      {snapshot.messages.map((message) => {
        const messageText = message.input
          .filter((block) => block.type === 'text')
          .map((block) => block.text ?? '')
          .join('\n');
        const parsedMessage = parseReplyQuotesFromMessage(messageText);
        const attachmentNames = message.input.flatMap((block) =>
          block.type !== 'text' && block.resource
            ? [
                decodeURIComponent(
                  block.resource.uri.slice('managed-input:///'.length),
                ),
              ]
            : [],
        );
        const previewLines = [parsedMessage.body, ...attachmentNames].filter(
          Boolean,
        );
        const editingMessage =
          activeEditing?.id === message.id ? activeEditing : undefined;
        const isBlocked = message.state === 'recovery_blocked';
        const statusLabel = t(
          message.state === 'queued'
            ? 'managed.queue.waiting'
            : message.state === 'claimed'
              ? 'managed.queue.claimed'
              : 'managed.queue.blocked',
        );
        return (
          <div
            key={message.id}
            data-queue-state={message.state}
            className={`flex flex-col gap-1.5 rounded-md border px-2.5 py-1.5 ${
              isBlocked
                ? 'border-destructive/40 bg-destructive/5'
                : 'border-border/60 bg-muted/25'
            }`}
          >
            {editingMessage ? (
              <>
                <textarea
                  aria-label={t('managed.queue.edit')}
                  rows={2}
                  className="w-full resize-y rounded border border-input bg-background px-2 py-1 text-sm text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40"
                  value={editingMessage.text}
                  onChange={(event) =>
                    setEditing({ ...editingMessage, text: event.target.value })
                  }
                />
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{statusLabel}</span>
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={
                        busy ||
                        (!editingMessage.text.trim() &&
                          parsedMessage.quotes.length === 0)
                      }
                      onClick={() => {
                        const expanded =
                          parsedMessage.quotes.length > 0
                            ? expandPromptWithReplyQuotes(
                                parsedMessage.quotes,
                                editingMessage.text,
                              )
                            : editingMessage.text;
                        if (
                          parsedMessage.quotes.length > 0 &&
                          exceedsExpandedPromptLength(
                            expanded,
                            MAX_QUOTED_PROMPT_LENGTH,
                          )
                        ) {
                          setError(
                            t('replyQuote.promptTooLong', {
                              current: expanded.length,
                              max: MAX_QUOTED_PROMPT_LENGTH,
                            }),
                          );
                          return;
                        }
                        const files: ManagedInputBlock[] =
                          message.input.flatMap((block) =>
                            block.resource
                              ? [
                                  {
                                    type: 'input_file' as const,
                                    name: decodeURIComponent(
                                      block.resource.uri.slice(
                                        'managed-input:///'.length,
                                      ),
                                    ),
                                    mime_type: block.resource.mimeType,
                                    text: block.resource.text,
                                  },
                                ]
                              : [],
                          );
                        void run({
                          action: 'edit',
                          messageId: message.id,
                          expectedRevision: editingMessage.revision,
                          input: [
                            { type: 'input_text', text: expanded },
                            ...files,
                          ],
                        });
                      }}
                    >
                      {t('managed.queue.save')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => setEditing(undefined)}
                    >
                      {t('managed.queue.cancelEdit')}
                    </Button>
                  </div>
                </div>
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="min-w-[min(100%,12rem)] flex-1 text-sm leading-5 whitespace-pre-wrap break-words text-foreground">
                  {parsedMessage.quotes.map((quote, index) => (
                    <div
                      key={`${quote.messageId}:${index}`}
                      className="truncate text-xs text-muted-foreground"
                    >
                      {formatReplyQuotePreview(quote.text)}
                    </div>
                  ))}
                  {previewLines.join('\n')}
                </div>
                <div className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                  <span
                    className={
                      isBlocked ? 'px-1 font-medium text-destructive' : 'px-1'
                    }
                  >
                    {statusLabel}
                  </span>
                  {(message.state === 'queued' || isBlocked) && (
                    <>
                      {message.state === 'queued' && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          disabled={busy}
                          onClick={() =>
                            setEditing({
                              id: message.id,
                              revision: message.revision,
                              text: parsedMessage.body,
                            })
                          }
                        >
                          <PencilIcon className="size-3" aria-hidden="true" />
                          {t('managed.queue.edit')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        disabled={busy}
                        onClick={() =>
                          void run({
                            action: 'withdraw',
                            messageId: message.id,
                            expectedRevision: message.revision,
                          })
                        }
                      >
                        <Trash2Icon className="size-3" aria-hidden="true" />
                        {t(
                          isBlocked && message.turnId
                            ? 'managed.queue.discard'
                            : 'managed.queue.withdraw',
                        )}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            )}
            {isBlocked && message.turnId && (
              <p className="text-xs text-muted-foreground">
                {t('managed.queue.unknownDelivery')}
              </p>
            )}
          </div>
        );
      })}
      {error && (
        <div role="alert" className="text-xs text-destructive">
          {error}
        </div>
      )}
    </section>
  );
  if (!docked) return content;
  return (
    <div
      className={composerStatusStackStyles.root}
      data-testid="composer-status-stack"
      data-has-queued="true"
    >
      {content}
    </div>
  );
}
